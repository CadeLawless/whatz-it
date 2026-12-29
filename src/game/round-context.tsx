import { setAudioModeAsync } from 'expo-audio';
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { Platform } from 'react-native';

import { useCatalog } from '@/catalog/catalog-provider';
import type { CatalogDeck, CatalogSnapshot } from '@/catalog/catalog-snapshot';
import { cardContentKey } from '@/game/daily-card-memory';
import { initialRoundState, roundReducer } from '@/game/game-reducer';
import type { CardOutcome, GameMode, RoundAction, RoundState } from '@/game/game-types';
import { clampRoundDuration } from '@/game/round-duration';
import { captureRoundDeck, resolveRoundDeck } from '@/game/round-deck-snapshot';
import { captureRoundResultSnapshot } from '@/game/round-result-snapshot';
import { resolveRoundTransition } from '@/game/round-transition';
import { shuffle, shuffleAvoidingFirst } from '@/game/shuffle';
import {
  loadRoundCardIds,
  rememberCard as rememberSeenCard,
  replenishRoundCardIds,
} from '@/storage/daily-card-memory';
import { rememberDeckPlayed } from '@/storage/deck-library-preferences';
import { patchRoundRecordingCompleteness, saveRoundResult } from '@/storage/round-history';
import { loadVideoPreferences } from '@/storage/video-preferences';
import {
  prepareRoundCameraPermissions,
  recoverRoundCameraPermission,
  RoundCamera,
  type RoundCapture,
  type RoundCameraRef,
} from '@/video/round-camera';
import {
  deleteRoundVideo,
  prepareLiveOverlayVideoExport,
  prepareRoundVideoExport,
  storeRoundVideo,
  type RoundVideo,
  type RoundVideoEvent,
} from '@/video/round-videos';
import { logVideoDiagnostic, warnVideoDiagnostic } from '@/video/video-diagnostics';
import type { RecordingCompleteness } from '@/video/recording-completeness';
import { traceAndroidGameplay } from '@/utils/android-gameplay-trace';

export type RecordingPreparation =
  | 'ready'
  | 'permission-requestable'
  | 'permission-denied'
  | 'permission-restricted'
  | 'unavailable'
  | 'error';

export type CaptureIssue =
  | 'start-failed'
  | 'resume-failed'
  | 'camera-session-failed'
  | 'segment-failed';

const CAMERA_CAPTURE_STOP_TIMEOUT_MS = 4_000;

type RoundContextValue = {
  round: RoundState;
  roundDeck: CatalogDeck | null;
  configureRound: (deckId: string, durationSeconds: number, mode?: GameMode) => Promise<boolean>;
  startRound: () => void;
  answerCard: (outcome: CardOutcome) => void;
  advanceCard: () => void;
  revealCard: () => void;
  expireRound: (endsAt: number) => void;
  finishRound: () => void;
  pauseRound: () => void;
  resumeRound: () => void;
  resetRound: () => void;
  currentVideo: RoundVideo | null;
  recordingCompleteness: RecordingCompleteness;
  isRecording: boolean;
  captureIssue: CaptureIssue | null;
  isVideoFinalizing: boolean;
  deleteCurrentVideo: () => Promise<void>;
  retryCurrentVideoExport: () => Promise<RoundVideo | null>;
  prepareRecording: () => Promise<RecordingPreparation>;
  recoverCameraPermission: () => ReturnType<typeof recoverRoundCameraPermission>;
  startRecording: () => Promise<boolean>;
  recordOverlayEvent: (event: Omit<RoundVideoEvent, 'atMs'>) => void;
  stopRecording: () => Promise<RoundVideo | null>;
  pauseRecording: () => Promise<void>;
  resumeRecording: (options?: { restoreOverlay?: boolean }) => Promise<boolean>;
  cancelRecording: () => Promise<void>;
  disableRecordingForRound: () => Promise<void>;
  retryCapture: () => Promise<boolean>;
  continueWithoutVideo: () => Promise<void>;
};

type CapturedRoundSegment = {
  capture: RoundCapture;
  durationMs: number;
  events: RoundVideoEvent[];
};

const RoundContext = createContext<RoundContextValue | null>(null);

export function RoundProvider({ children }: PropsWithChildren) {
  const { catalog } = useCatalog();
  const catalogRef = useRef(catalog);
  const roundDeckRef = useRef<CatalogDeck | null>(null);
  const [roundDeck, setRoundDeck] = useState<CatalogDeck | null>(null);
  useEffect(() => {
    catalogRef.current = catalog;
  }, [catalog]);
  // Keep round actions stable while a verified remote catalog snapshot replaces
  // the local one. Ready-screen camera/audio startup is asynchronous; changing
  // these callbacks during that sequence can cancel its effect and strand the
  // screen on GET READY even though recording already began.
  const getDeckById = useCallback(
    (deckId: string | undefined) =>
      resolveRoundDeck(catalogRef.current, roundDeckRef.current, deckId),
    [],
  );
  const [round, commitAction] = useReducer(roundReducer, initialRoundState);
  // Track accepted actions immediately so rapid inputs before a React commit
  // cannot remember a card that the reducer did not reveal.
  const actionRound = useRef(initialRoundState);
  const savedRoundId = useRef('');
  const roundRecordingEnabled = useRef(true);
  const roundMicrophoneEnabled = useRef(true);
  const committedRoundEndsAt = useRef(round.endsAt);
  useLayoutEffect(() => { committedRoundEndsAt.current = round.endsAt; }, [round.endsAt]);
  const [cameraEnabled, setCameraEnabled] = useState(false);
  const [microphoneEnabled, setMicrophoneEnabled] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [captureIssue, setCaptureIssue] = useState<CaptureIssue | null>(null);
  const [isVideoFinalizing, setIsVideoFinalizing] = useState(false);
  const [currentVideo, setCurrentVideo] = useState<RoundVideo | null>(null);
  const [recordingCompleteness, setRecordingCompleteness] = useState<RecordingCompleteness>('no-recording');
  const cameraRef = useRef<RoundCameraRef>(null);
  const cameraReady = useRef(false);
  const cameraReadyResolver = useRef<((ready: boolean) => void) | null>(null);
  const recordingCancelled = useRef(false);
  const preparationPromise = useRef<Promise<RecordingPreparation> | null>(null);
  const startingPromise = useRef<Promise<boolean> | null>(null);
  const cancellingPromise = useRef<Promise<void> | null>(null);
  const recordingActive = useRef(false);
  const stoppingPromise = useRef<Promise<RoundVideo | null> | null>(null);
  const segmentStoppingPromise = useRef<Promise<void> | null>(null);
  const recordingStartedAt = useRef<number | null>(null);
  const recordingEvents = useRef<RoundVideoEvent[]>([]);
  const recordingSegments = useRef<CapturedRoundSegment[]>([]);
  const recordingDegraded = useRef(false);

  const rememberCard = useCallback((deckId: string | null, cardId: string | undefined) => {
    if (!deckId || !cardId) return;
    const card = getDeckById(deckId)?.cards.find((candidate) => candidate.id === cardId);
    if (card) rememberSeenCard(deckId, card);
  }, [getDeckById]);

  const dispatch = useCallback((action: RoundAction) => {
    const previous = actionRound.current;
    const transition = resolveRoundTransition(previous, action);
    actionRound.current = transition.round;
    commitAction(action);
    if (transition.round.status === 'finished' && previous.status !== 'finished' &&
        transition.round.startedAt !== null) {
      const resultSnapshot = captureRoundResultSnapshot(transition.round,
        getDeckById(transition.round.deckId ?? undefined) ?? null);
      const savedCompleteness: RecordingCompleteness = !roundRecordingEnabled.current
        ? 'no-recording'
        : recordingDegraded.current
          ? (recordingSegments.current.length > 0 || recordingActive.current ? 'incomplete' : 'no-recording')
          : 'complete';
      if (resultSnapshot) void saveRoundResult({
        id: savedRoundId.current, deckId: resultSnapshot.deckId,
        createdAt: transition.round.startedAt, resultSnapshot,
        recordingCompleteness: savedCompleteness,
      }).catch((error) => warnVideoDiagnostic('round results could not be saved', error));
    }
    if (transition.round.mode === 'pass-n-play' && transition.revealedCardId) {
      rememberCard(transition.round.deckId, transition.revealedCardId);
      if (previous.status === 'ready' && transition.round.deckId) {
        void rememberDeckPlayed(transition.round.deckId);
      }
    }
  }, [getDeckById, rememberCard]);

  const latchCaptureIssue = useCallback((issue: CaptureIssue) => {
    const current = actionRound.current;
    if (!roundRecordingEnabled.current || current.status === 'idle' ||
        current.status === 'ready' || current.status === 'finished') return;
    recordingActive.current = false;
    recordingDegraded.current = true;
    recordingStartedAt.current = null;
    setIsRecording(false);
    setCaptureIssue((existing) => existing ?? issue);
    if (current.status !== 'paused') dispatch({ type: 'PAUSE', now: Date.now() });
  }, [dispatch]);

  const recordOverlayEvent = useCallback((event: Omit<RoundVideoEvent, 'atMs'>) => {
    if (recordingStartedAt.current === null || !recordingActive.current) return;
    const atMs = Math.max(0, Date.now() - recordingStartedAt.current);
    const previous = recordingEvents.current.at(-1);
    if (
      previous?.kind === event.kind &&
      previous.text === event.text &&
      previous.byline === event.byline
    ) return;
    const timerEndsAtMs = event.timerEndsAtMs === undefined && committedRoundEndsAt.current !== null
      ? Math.max(0, committedRoundEndsAt.current - recordingStartedAt.current)
      : event.timerEndsAtMs;
    const timedEvent = { ...event, ...(timerEndsAtMs === undefined ? {} : { timerEndsAtMs }), atMs };
    recordingEvents.current.push(timedEvent);
    cameraRef.current?.recordOverlayEvent(timedEvent);
  }, []);

  const getRecordingTimerEndsAtMs = useCallback((endsAt: number | null) => {
    if (endsAt === null || recordingStartedAt.current === null) return undefined;
    return Math.max(0, endsAt - recordingStartedAt.current);
  }, []);

  const prepareRecording = useCallback(() => {
    if (!roundRecordingEnabled.current) return Promise.resolve<RecordingPreparation>('unavailable');
    // Retry is a new preparation only after the previous cancellation settled.
    if (!cancellingPromise.current && !startingPromise.current) recordingCancelled.current = false;
    logVideoDiagnostic('recording preparation requested', {
      cameraReady: cameraReady.current,
      hasCameraRef: !!cameraRef.current,
      hasExistingPreparation: !!preparationPromise.current,
      platform: Platform.OS,
    });
    if (Platform.OS === 'web') {
      logVideoDiagnostic('recording preparation unavailable on web');
      return Promise.resolve<RecordingPreparation>('unavailable');
    }
    if (cameraReady.current && cameraRef.current) {
      logVideoDiagnostic('recording preparation reused ready camera');
      return Promise.resolve<RecordingPreparation>('ready');
    }
    if (preparationPromise.current) {
      logVideoDiagnostic('recording preparation joined existing request');
      return preparationPromise.current;
    }

    preparationPromise.current = (async () => {
      const permissions = await prepareRoundCameraPermissions({ microphone: roundMicrophoneEnabled.current });
      logVideoDiagnostic('recording permissions returned to round context', permissions);
      if (recordingCancelled.current) {
        logVideoDiagnostic('recording preparation abandoned because round was cancelled');
        return 'unavailable' as const;
      }
      if (!permissions.cameraGranted) {
        logVideoDiagnostic('recording preparation stopped because camera permission is unavailable', {
          cameraState: permissions.cameraState,
        });
        if (permissions.cameraState === 'requestable') return 'permission-requestable' as const;
        if (permissions.cameraState === 'restricted') return 'permission-restricted' as const;
        return 'permission-denied' as const;
      }

      setMicrophoneEnabled(permissions.microphoneGranted);
      setCameraEnabled(true);
      logVideoDiagnostic('camera enabled; waiting for native started callback', {
        microphoneEnabled: permissions.microphoneGranted,
      });
      if (cameraReady.current) {
        logVideoDiagnostic('camera became ready before wait began');
        return 'ready' as const;
      }
      const waitForCameraStart = (attempt: number, timeoutMs: number) => new Promise<boolean>((resolve) => {
        const timeout = setTimeout(() => {
          cameraReadyResolver.current = null;
          warnVideoDiagnostic(
            'camera readiness wait timed out',
            new Error(`Camera did not report ready within ${timeoutMs} ms`),
            { attempt, timeoutMs },
          );
          resolve(false);
        }, timeoutMs);
        cameraReadyResolver.current = (value) => {
          clearTimeout(timeout);
          logVideoDiagnostic('camera readiness resolver completed', { attempt, value });
          resolve(value);
        };
      });
      let ready = await waitForCameraStart(1, 6000);
      if (!ready && !recordingCancelled.current) {
        // A cold iOS session can miss its first onStarted callback. Toggling
        // isActive gives it the same restart that makes manual Retry succeed.
        logVideoDiagnostic('automatically restarting camera after first readiness timeout');
        cameraReady.current = false;
        setCameraEnabled(false);
        await new Promise<void>((resolve) => setTimeout(resolve, 200));
        if (!recordingCancelled.current) {
          setCameraEnabled(true);
          ready = await waitForCameraStart(2, 8000);
        }
      }
      logVideoDiagnostic('recording preparation completed camera wait', { ready });
      return ready ? ('ready' as const) : ('error' as const);
    })()
      .catch((error) => {
        warnVideoDiagnostic('recording preparation failed', error);
        cameraReady.current = false;
        setCameraEnabled(false);
        return 'error' as const;
      })
      .finally(() => {
        logVideoDiagnostic('recording preparation request settled');
        preparationPromise.current = null;
      });
    return preparationPromise.current;
  }, []);

  const startRecordingSegment = useCallback(() => {
    if (startingPromise.current) return startingPromise.current;
    startingPromise.current = (async () => {
      logVideoDiagnostic('round recording start requested from context', {
        cameraReady: cameraReady.current,
        hasCameraRef: !!cameraRef.current,
        recordingActive: recordingActive.current,
        roundDurationSeconds: round.durationSeconds,
      });
      if (!roundRecordingEnabled.current || recordingCancelled.current || !cameraReady.current || !cameraRef.current || recordingActive.current) {
        warnVideoDiagnostic('round recording start rejected by context guard', new Error('Recording prerequisites failed'), {
          cameraReady: cameraReady.current,
          hasCameraRef: !!cameraRef.current,
          recordingActive: recordingActive.current,
        });
        return false;
      }
      const startedAt = await cameraRef.current.startRecording(round.durationSeconds + 30);
      if (recordingCancelled.current) {
        await cameraRef.current?.cancelRecording();
        return false;
      }
      if (startedAt === null) {
        warnVideoDiagnostic('native round recording returned no start time', new Error('Recording failed to start'));
        latchCaptureIssue(round.status === 'paused' ? 'resume-failed' : 'start-failed');
        return false;
      }
      recordingEvents.current = [];
      recordingStartedAt.current = startedAt;
      recordingActive.current = true;
      setIsRecording(true);
      logVideoDiagnostic('round recording marked active in context', { startedAt });
      return true;
    })().catch((error) => {
      warnVideoDiagnostic('round recording startup failed', error);
      latchCaptureIssue(round.status === 'paused' ? 'resume-failed' : 'start-failed');
      return false;
    }).finally(() => { startingPromise.current = null; });
    return startingPromise.current;
  }, [latchCaptureIssue, round.durationSeconds, round.status]);

  const startRecording = useCallback(async () => {
    recordingSegments.current = [];
    return startRecordingSegment();
  }, [startRecordingSegment]);

  const suspendCameraSession = useCallback(() => {
    logVideoDiagnostic('suspending camera session', {
      recordingActive: recordingActive.current,
      hasPendingPreparation: !!preparationPromise.current,
      hasPendingStart: !!startingPromise.current,
    });
    cameraReady.current = false;
    recordingActive.current = false;
    recordingStartedAt.current = null;
    setIsRecording(false);
    setCameraEnabled(false);
    setMicrophoneEnabled(false);
  }, []);

  const captureActiveSegment = useCallback(async () => {
    const captureStartedAt = Date.now();
    const startedAt = recordingStartedAt.current;
    if (!recordingActive.current || startedAt === null) return null;
    recordingActive.current = false;
    setIsRecording(false);
    const events = [...recordingEvents.current];
    recordingStartedAt.current = null;
    const stoppedAt = Date.now();
    const cameraStopStartedAt = Date.now();
    const capture = await withTimeout(
      cameraRef.current?.stopRecording() ?? Promise.resolve(null),
      CAMERA_CAPTURE_STOP_TIMEOUT_MS,
      'Camera recording did not stop in time.',
    );
    recordingEvents.current = [];
    if (!capture) return null;
    const segment: CapturedRoundSegment = {
      capture,
      durationMs: Math.max(1, stoppedAt - startedAt),
      events,
    };
    recordingSegments.current.push(segment);
    logVideoDiagnostic('round recording segment captured', {
      durationMs: segment.durationMs,
      cameraStopElapsedMs: Date.now() - cameraStopStartedAt,
      eventCount: events.length,
      segmentCaptureElapsedMs: Date.now() - captureStartedAt,
      segmentCount: recordingSegments.current.length,
    });
    return segment;
  }, []);

  const pauseRecording = useCallback(async () => {
    logVideoDiagnostic('pause recording requested', {
      recordingActive: recordingActive.current,
      hasPendingPreparation: !!preparationPromise.current,
      hasPendingStart: !!startingPromise.current,
    });
    if (segmentStoppingPromise.current) return segmentStoppingPromise.current;
    let pausedActiveSegment = false;
    segmentStoppingPromise.current = (async () => {
      await startingPromise.current;
      if (recordingCancelled.current || !recordingActive.current) return null;
      pausedActiveSegment = true;
      return captureActiveSegment();
    })()
      .catch((error) => {
        warnVideoDiagnostic('round recording segment pause failed', error);
        latchCaptureIssue('segment-failed');
        return null;
      })
      .then(() => undefined)
      .finally(() => {
        segmentStoppingPromise.current = null;
        if (pausedActiveSegment) suspendCameraSession();
      });
    return segmentStoppingPromise.current;
  }, [captureActiveSegment, latchCaptureIssue, suspendCameraSession]);

  const resumeRecording = useCallback(async (options?: { restoreOverlay?: boolean }) => {
    if (segmentStoppingPromise.current) await segmentStoppingPromise.current;
    if (!roundRecordingEnabled.current) return true;
    if (
      recordingCancelled.current ||
      round.status === 'idle'
    ) return false;
    if (recordingActive.current) {
      logVideoDiagnostic('round recording resume reused active segment');
      return true;
    }
    const preparation = await prepareRecording();
    if (preparation !== 'ready') return false;
    const started = await startRecordingSegment();
    if (!started) return false;
    if (round.status === 'ready' || options?.restoreOverlay === false) return true;
    if (round.status === 'finished') {
      recordOverlayEvent({ kind: 'times-up', text: "TIME'S UP!" });
      return true;
    }

    const activeStatus = round.status === 'paused' ? round.pausedStatus : round.status;
    const cardId =
      activeStatus === 'feedback'
        ? round.cardOrder[round.currentCardIndex + 1]
        : round.cardOrder[round.currentCardIndex];
    const deck = getDeckById(round.deckId ?? undefined);
    const card = deck?.cards.find((candidate) => candidate.id === cardId);
    const resumedEndsAt = round.status === 'paused'
      ? Date.now() + Math.max(0, round.remainingMs ?? 0)
      : round.endsAt;
    if (round.mode === 'pass-n-play' && (activeStatus === 'handoff' ||
        (activeStatus === 'feedback' && round.latestOutcome === 'correct'))) {
      recordOverlayEvent({ kind: 'countdown', text: 'Pass the phone then tap the screen',
        timerEndsAtMs: getRecordingTimerEndsAtMs(resumedEndsAt) });
      return true;
    }
    if (card) {
      recordOverlayEvent({
        kind: 'card',
        text: card.text,
        byline: card.byline,
        timerEndsAtMs: getRecordingTimerEndsAtMs(resumedEndsAt),
      });
    }
    return true;
  }, [
    getDeckById,
    getRecordingTimerEndsAtMs,
    prepareRecording,
    recordOverlayEvent,
    round,
    startRecordingSegment,
  ]);

  const finishCameraSession = useCallback(() => {
    logVideoDiagnostic('finishing camera session', {
      recordingActive: recordingActive.current,
      hasPendingPreparation: !!preparationPromise.current,
    });
    cameraReady.current = false;
    recordingActive.current = false;
    setIsRecording(false);
    recordingStartedAt.current = null;
    recordingSegments.current = [];
    setCameraEnabled(false);
    setMicrophoneEnabled(false);
    logVideoDiagnostic('resetting global audio mode after recording session');
    return setAudioModeAsync({
      allowsRecording: false,
      interruptionMode: 'mixWithOthers',
      playsInSilentMode: true,
      shouldRouteThroughEarpiece: false,
    })
      .then(() => logVideoDiagnostic('global audio mode reset after recording session'))
      .catch((error) => warnVideoDiagnostic('global audio mode reset failed', error));
  }, []);

  const stopRecording = useCallback(async () => {
    if (stoppingPromise.current) {
      logVideoDiagnostic('round video finalization joined existing request');
      return stoppingPromise.current;
    }
    if (!recordingActive.current && recordingSegments.current.length === 0) {
      setIsVideoFinalizing(false);
      const emptyCompleteness: RecordingCompleteness = recordingDegraded.current ||
        !roundRecordingEnabled.current ? 'no-recording' : 'complete';
      setRecordingCompleteness(emptyCompleteness);
      if (savedRoundId.current) {
        await patchRoundRecordingCompleteness(savedRoundId.current, emptyCompleteness).catch((error) =>
          warnVideoDiagnostic('empty round recording status could not patch saved results', error));
      }
      await finishCameraSession();
      return currentVideo;
    }
    if (!round.deckId) {
      setIsVideoFinalizing(false);
      await finishCameraSession();
      return null;
    }
    const deckId = round.deckId;
    const roundId = savedRoundId.current;
    const resultSnapshot = captureRoundResultSnapshot(round, roundDeck);
    const completeness: RecordingCompleteness = recordingDegraded.current
      ? (recordingSegments.current.length > 0 || recordingActive.current ? 'incomplete' : 'no-recording')
      : (roundRecordingEnabled.current ? 'complete' : 'no-recording');
    const finalizationId = `finalize-${Date.now().toString(36)}`;
    const finalizationStartedAt = Date.now();
    logVideoDiagnostic('round video finalization started', {
      deckId,
      finalizationId,
      hasActiveSegment: recordingActive.current,
      pendingSegmentCount: recordingSegments.current.length,
      platform: Platform.OS,
    });
    setIsVideoFinalizing(true);
    stoppingPromise.current = (async () => {
      const temporaryUris: (string | undefined)[] = [];
      try {
        if (segmentStoppingPromise.current) {
          const pendingStopStartedAt = Date.now();
          await segmentStoppingPromise.current;
          logVideoDiagnostic('pending segment stop completed during finalization', {
            elapsedMs: Date.now() - pendingStopStartedAt,
            finalizationId,
          });
        }
        if (recordingActive.current) {
          const captureStartedAt = Date.now();
          await captureActiveSegment();
          logVideoDiagnostic('active segment captured during finalization', {
            elapsedMs: Date.now() - captureStartedAt,
            finalizationId,
          });
        }
        const segments = [...recordingSegments.current];
        if (segments.length === 0) {
          setRecordingCompleteness('no-recording');
          await patchRoundRecordingCompleteness(roundId, 'no-recording');
          return null;
        }

        logVideoDiagnostic('round video segments ready for persistence', {
          finalizationId,
          segmentCount: segments.length,
          segments: segments.map((segment, index) => ({
            durationMs: segment.durationMs,
            eventCount: segment.events.length,
            hasMicrophone: !!segment.capture.microphoneUri,
            index,
          })),
          totalElapsedMs: Date.now() - finalizationStartedAt,
        });

        segments.forEach(({ capture }) => {
          temporaryUris.push(
            capture.videoUri,
            capture.microphoneUri,
            capture.liveOverlay?.uri,
          );
        });
        // Match the known-good Wednesday behavior: the microphone naturally
        // captures the audible game sounds, so use it directly and never mix
        // a second clean copy of a cue into the exported video.
        const preparedSegments = segments.map(({ capture }) => ({
          videoUri: capture.videoUri,
          audioUri: capture.microphoneUri ?? null,
        }));

        let videoUri = preparedSegments[0].videoUri;
        let audioUri = preparedSegments[0].audioUri ?? undefined;
        let finalCompleteness = completeness;
        let stitchFallbackUsed = false;
        const allSegmentsHaveLiveOverlays = segments.every(
          ({ capture }) => !!capture.liveOverlay,
        );
        if (preparedSegments.length > 1) {
          const stitchStartedAt = Date.now();
          try {
            const { muxLiveOverlayVideo, stitchRoundVideoSegments, supportsLiveOverlayMux } =
              await import('whatz-it-video-export');
            logVideoDiagnostic('round recording segment stitch started', {
              finalizationId,
              segmentCount: preparedSegments.length,
            });
            let cleanSegments = preparedSegments;
            if (allSegmentsHaveLiveOverlays && preparedSegments.some((segment) => !!segment.audioUri)) {
              if (!supportsLiveOverlayMux()) {
                throw new Error('The installed native exporter does not support live-overlay muxing.');
              }
              cleanSegments = await Promise.all(
                segments.map(async ({ capture }) => {
                  if (!capture.microphoneUri) {
                    return { videoUri: capture.videoUri, audioUri: null };
                  }
                  const muxedUri = await muxLiveOverlayVideo(
                    capture.videoUri,
                    capture.microphoneUri,
                    capture.microphoneOffsetMs,
                  );
                  temporaryUris.push(muxedUri);
                  return { videoUri: muxedUri, audioUri: null };
                }),
              );
            }
            videoUri = await stitchRoundVideoSegments(cleanSegments);
            temporaryUris.push(videoUri);
            // The stitched MP4 contains the selected audio track for every segment.
            audioUri = undefined;
            logVideoDiagnostic('round recording segments stitched', {
              segmentCount: preparedSegments.length,
              elapsedMs: Date.now() - stitchStartedAt,
              finalizationId,
              videoUri,
            });
          } catch (error) {
            // A valid completed segment is still useful. Persist it unchanged
            // and make the degraded outcome explicit instead of losing all media.
            finalCompleteness = 'incomplete';
            stitchFallbackUsed = true;
            videoUri = preparedSegments[0].videoUri;
            audioUri = preparedSegments[0].audioUri ?? undefined;
            warnVideoDiagnostic('round recording stitch failed; preserving first segment', error, {
              elapsedMs: Date.now() - stitchStartedAt,
              finalizationId,
              segmentCount: preparedSegments.length,
            });
          }
        } else if (segments[0].capture.liveOverlay) {
          const liveOverlay = segments[0].capture.liveOverlay;
          logVideoDiagnostic('live overlay capture completed', {
            ...liveOverlay,
            finalizationId,
          });
        }

        let offsetMs = 0;
        const events = segments.flatMap((segment) => {
          const adjusted = segment.events.map((event) => ({
            ...event,
            atMs: event.atMs + offsetMs,
            timerEndsAtMs:
              event.timerEndsAtMs === undefined
                ? undefined
                : event.timerEndsAtMs + offsetMs,
          }));
          offsetMs += segment.durationMs;
          return adjusted;
        });

        const persistenceStartedAt = Date.now();
        logVideoDiagnostic('round video persistence started', {
          eventCount: events.length,
          finalizationId,
          hasSeparateAudio: !!audioUri,
          segmentCount: segments.length,
        });
        const video = await storeRoundVideo(
          videoUri,
          audioUri,
          deckId,
          stitchFallbackUsed ? [] : events,
          finalizationId,
          undefined,
          false,
          !stitchFallbackUsed && allSegmentsHaveLiveOverlays,
          resultSnapshot,
          roundId,
          finalCompleteness,
        );
        await patchRoundRecordingCompleteness(roundId, finalCompleteness, video.id).catch((error) =>
          warnVideoDiagnostic('round video could not be linked to saved results', error));
        setRecordingCompleteness(finalCompleteness);
        setCurrentVideo(video);
        setIsVideoFinalizing(false);
        logVideoDiagnostic('round video published to results screen', {
          finalizationId,
          persistenceElapsedMs: Date.now() - persistenceStartedAt,
          totalElapsedMs: Date.now() - finalizationStartedAt,
          videoId: video.id,
        });
        if (stitchFallbackUsed) {
          logVideoDiagnostic('incomplete raw segment ready for playback and export', {
            finalizationId,
            videoId: video.id,
          });
        } else if (allSegmentsHaveLiveOverlays) {
          logVideoDiagnostic('round video live branded export dispatched', {
            finalizationId,
            videoId: video.id,
          });
          const preparedVideo = await prepareLiveOverlayVideoExport(
            video,
            segments.map(({ capture }) => ({
              videoUri: capture.liveOverlay!.uri,
              audioUri:
                segments.length === 1
                  ? video.audioUri ?? null
                  : capture.microphoneUri ?? null,
              microphoneOffsetMs: capture.microphoneOffsetMs,
            })),
          );
          logVideoDiagnostic('round video live branded export returned to context', {
            exportStatus: preparedVideo.exportStatus,
            finalizationId,
            totalElapsedMs: Date.now() - finalizationStartedAt,
            videoId: preparedVideo.id,
          });
          setCurrentVideo((activeVideo) =>
            activeVideo?.id === preparedVideo.id ? preparedVideo : activeVideo,
          );
        } else {
          logVideoDiagnostic('round video background overlay export dispatched', {
            finalizationId,
            videoId: video.id,
          });
          void prepareRoundVideoExport(video).then((preparedVideo) => {
            logVideoDiagnostic('round video background overlay export returned to context', {
              exportStatus: preparedVideo.exportStatus,
              finalizationId,
              totalElapsedMs: Date.now() - finalizationStartedAt,
              videoId: preparedVideo.id,
            });
            setCurrentVideo((activeVideo) =>
              activeVideo?.id === preparedVideo.id ? preparedVideo : activeVideo,
            );
          });
        }
        return video;
      } catch (error) {
        warnVideoDiagnostic('round video storage failed', error, {
          finalizationId,
          totalElapsedMs: Date.now() - finalizationStartedAt,
        });
        setIsVideoFinalizing(false);
        const failedCompleteness = recordingSegments.current.length > 0 ? 'incomplete' : 'no-recording';
        setRecordingCompleteness(failedCompleteness);
        await patchRoundRecordingCompleteness(roundId, failedCompleteness).catch((patchError) =>
          warnVideoDiagnostic('round recording failure could not patch saved results', patchError));
        return null;
      } finally {
        const cleanupStartedAt = Date.now();
        await cleanupTemporaryFiles(temporaryUris);
        logVideoDiagnostic('round video temporary file cleanup completed', {
          cleanupElapsedMs: Date.now() - cleanupStartedAt,
          finalizationId,
          temporaryFileCount: temporaryUris.filter(Boolean).length,
          totalElapsedMs: Date.now() - finalizationStartedAt,
        });
        recordingEvents.current = [];
        setIsVideoFinalizing(false);
        await finishCameraSession();
        stoppingPromise.current = null;
      }
    })();
    return stoppingPromise.current;
  }, [captureActiveSegment, currentVideo, finishCameraSession, round, roundDeck]);

  const cancelRecording = useCallback(() => {
    if (cancellingPromise.current) return cancellingPromise.current;
    recordingCancelled.current = true;
    cameraReadyResolver.current?.(false);
    cameraReadyResolver.current = null;
    cancellingPromise.current = (async () => {
      try {
        // Native startup can finish after the screen has left. Join it before
        // teardown, and keep a new deck from reusing this session meanwhile.
        await startingPromise.current;
        await preparationPromise.current;
        await segmentStoppingPromise.current;
        if (recordingActive.current) await cameraRef.current?.cancelRecording();
      } catch {
        // Nothing needs cleaning up when the native recorder did not produce a file.
      } finally {
        await cleanupTemporaryFiles(
          recordingSegments.current.flatMap(({ capture }) => [
            capture.videoUri,
            capture.microphoneUri,
          ]),
        );
        recordingEvents.current = [];
        setIsVideoFinalizing(false);
        await finishCameraSession();
      }
    })().finally(() => { cancellingPromise.current = null; });
    return cancellingPromise.current;
  }, [finishCameraSession]);

  const disableRecordingForRound = useCallback(async () => {
    roundRecordingEnabled.current = false;
    await cancelRecording();
  }, [cancelRecording]);

  const retryCapture = useCallback(async () => {
    const started = await resumeRecording();
    if (!started) return false;
    setCaptureIssue(null);
    if (actionRound.current.status === 'paused') {
      dispatch({ type: 'RESUME', now: Date.now() });
    }
    return true;
  }, [dispatch, resumeRecording]);

  const continueWithoutVideo = useCallback(async () => {
    roundRecordingEnabled.current = false;
    await segmentStoppingPromise.current;
    if (recordingActive.current) await captureActiveSegment().catch(() => null);
    suspendCameraSession();
    setCaptureIssue(null);
    if (actionRound.current.status === 'paused') {
      dispatch({ type: 'RESUME', now: Date.now() });
    }
  }, [captureActiveSegment, dispatch, suspendCameraSession]);

  const deleteCurrentVideo = useCallback(async () => {
    const video = currentVideo;
    if (!video) return;
    await deleteRoundVideo(video.id);
    setCurrentVideo((activeVideo) => (activeVideo?.id === video.id ? null : activeVideo));
  }, [currentVideo]);

  const retryCurrentVideoExport = useCallback(async () => {
    const video = currentVideo;
    if (!video) return null;
    setCurrentVideo((activeVideo) =>
      activeVideo?.id === video.id
        ? { ...activeVideo, exportStatus: 'preparing' }
        : activeVideo,
    );
    const preparedVideo = await prepareRoundVideoExport(video);
    setCurrentVideo((activeVideo) =>
      activeVideo?.id === preparedVideo.id ? preparedVideo : activeVideo,
    );
    return preparedVideo;
  }, [currentVideo]);

  const resetRound = useCallback(() => {
    roundDeckRef.current = null;
    setRoundDeck(null);
    setIsRecording(false);
    setCaptureIssue(null);
    dispatch({ type: 'RESET' });
  }, [dispatch]);

  const value = useMemo<RoundContextValue>(
    () => ({
      round,
      roundDeck,
      currentVideo,
      recordingCompleteness,
      isRecording,
      captureIssue,
      isVideoFinalizing,
      deleteCurrentVideo,
      retryCurrentVideoExport,
      prepareRecording,
      recoverCameraPermission: recoverRoundCameraPermission,
      startRecording,
      recordOverlayEvent,
      stopRecording,
      pauseRecording,
      resumeRecording,
      cancelRecording,
      disableRecordingForRound,
      retryCapture,
      continueWithoutVideo,
      configureRound: async (deckId, durationSeconds, mode = 'classic') => {
        if (cancellingPromise.current) await cancellingPromise.current;
        if (stoppingPromise.current) await stoppingPromise.current;
        const deck = catalogRef.current.getDeckById(deckId);
        if (!deck) return false;
        const capturedDeck = captureRoundDeck(deck);
        const cardIds = await loadRoundCardIds(
          capturedDeck.id,
          capturedDeck.cards,
          catalogRef.current.decks,
        );
        if (cardIds.length === 0) return false;
        const videoPreferences = await loadVideoPreferences().catch(() => ({ classic: false, 'pass-n-play': false, microphone: false }));
        roundRecordingEnabled.current = videoPreferences[mode];
        roundMicrophoneEnabled.current = videoPreferences.microphone;
        logVideoDiagnostic('round capture preferences loaded', {
          mode,
          recordingEnabled: roundRecordingEnabled.current,
          microphoneEnabled: roundMicrophoneEnabled.current,
        });
        if (mode === 'pass-n-play' || !roundRecordingEnabled.current) {
          logVideoDiagnostic('clearing previous camera session before round configuration', { mode });
          await cancelRecording();
          setCameraEnabled(false);
          setMicrophoneEnabled(false);
        }
        roundDeckRef.current = capturedDeck;
        savedRoundId.current = `${Date.now()}-round-${Math.random().toString(36).slice(2, 10)}`;
        setRoundDeck(capturedDeck);
        recordingCancelled.current = false;
        recordingEvents.current = [];
        recordingSegments.current = [];
        recordingDegraded.current = false;
        recordingStartedAt.current = null;
        setIsRecording(false);
        setCaptureIssue(null);
        setCurrentVideo(null);
        setRecordingCompleteness(roundRecordingEnabled.current ? 'complete' : 'no-recording');
        dispatch({
          type: 'CONFIGURE',
          mode,
          deckId,
          durationSeconds: clampRoundDuration(durationSeconds),
          cardOrder: shuffle(cardIds),
        });
        return true;
      },
      startRound: () => {
        if (actionRound.current.mode === 'pass-n-play') {
          dispatch({ type: 'START', now: Date.now() });
          return;
        }
        if (round.deckId) void rememberDeckPlayed(round.deckId);
        const cardId = round.cardOrder[round.currentCardIndex];
        rememberCard(round.deckId, cardId);
        const deck = getDeckById(round.deckId ?? undefined);
        const card = deck?.cards.find((candidate) => candidate.id === cardId);
        if (card) {
          recordOverlayEvent({
            kind: 'card',
            text: card.text,
            byline: card.byline,
            timerEndsAtMs: getRecordingTimerEndsAtMs(
              Date.now() + round.durationSeconds * 1000,
            ),
          });
        }
        dispatch({ type: 'START', now: Date.now() });
      },
      answerCard: (outcome) => {
        if (actionRound.current.mode === 'pass-n-play') {
          dispatch({ type: 'ANSWER', outcome, now: Date.now() });
          return;
        }
        traceAndroidGameplay('answerCard.enter');
        if (Platform.OS === 'android') {
          traceAndroidGameplay('reducer.dispatch');
          dispatch({ type: 'ANSWER', outcome, now: Date.now() });
          traceAndroidGameplay('reducer.dispatch-returned');
          // GameScreen records the overlay from committed feedback. Keep this
          // input turn free of recording/native work before React can render.
          return;
        }
        recordOverlayEvent({
          kind: outcome === 'correct' ? 'correct' : 'passed',
          text: outcome === 'correct' ? 'CORRECT!' : 'PASS',
          timerEndsAtMs: getRecordingTimerEndsAtMs(round.endsAt),
        });
        traceAndroidGameplay('reducer.dispatch');
        dispatch({ type: 'ANSWER', outcome, now: Date.now() });
        traceAndroidGameplay('reducer.dispatch-returned');
      },
      advanceCard: () => {
        if (actionRound.current.mode === 'pass-n-play') {
          const current = actionRound.current;
          if (current.status !== 'feedback') return;
          dispatch({
            type: 'ADVANCE', now: Date.now(),
            replenishedCardOrder: current.latestOutcome === 'correct' || current.cardOrder[current.currentCardIndex + 1]
              ? undefined : replenishDeck(current, getDeckById),
          });
          return;
        }
        if (round.status === 'feedback') {
          let nextCardId = round.cardOrder[round.currentCardIndex + 1];
          const replenishedCardOrder = nextCardId
            ? undefined
            : replenishDeck(round, getDeckById);
          if (replenishedCardOrder?.length) nextCardId = replenishedCardOrder[0];
          rememberCard(round.deckId, nextCardId);
          const deck = getDeckById(round.deckId ?? undefined);
          const card = deck?.cards.find((candidate) => candidate.id === nextCardId);
          if (card) {
            recordOverlayEvent({
              kind: 'card',
              text: card.text,
              byline: card.byline,
              timerEndsAtMs: getRecordingTimerEndsAtMs(round.endsAt),
            });
          }
          dispatch({ type: 'ADVANCE', replenishedCardOrder });
          return;
        }
        dispatch({ type: 'ADVANCE' });
      },
      revealCard: () => {
        const current = actionRound.current;
        if (current.mode !== 'pass-n-play' || current.status !== 'handoff') return;
        const replenishedCardOrder = current.cardOrder[current.currentCardIndex + 1]
          ? undefined : replenishDeck(current, getDeckById);
        dispatch({ type: 'REVEAL', now: Date.now(),
          replenishedCardOrder });
      },
      expireRound: (endsAt) => {
        dispatch({ type: 'EXPIRE', now: Date.now(), endsAt });
      },
      finishRound: () => {
        recordOverlayEvent({ kind: 'times-up', text: "TIME'S UP!" });
        dispatch({ type: 'FINISH', now: Date.now() });
      },
      pauseRound: () => {
        dispatch({ type: 'PAUSE', now: Date.now() });
      },
      resumeRound: () => {
        if (actionRound.current.mode === 'pass-n-play') {
          const current = actionRound.current;
          dispatch({
            type: 'RESUME', now: Date.now(),
            replenishedCardOrder: current.status === 'paused' && current.pausedStatus === 'feedback' && current.latestOutcome !== 'correct' &&
              !current.cardOrder[current.currentCardIndex + 1]
              ? replenishDeck(current, getDeckById) : undefined,
          });
          return;
        }
        let replenishedCardOrder: string[] | undefined;
        if (
          round.status === 'paused' &&
          round.pausedStatus === 'feedback' &&
          (round.remainingMs ?? 0) > 0
        ) {
          let nextCardId = round.cardOrder[round.currentCardIndex + 1];
          replenishedCardOrder = nextCardId
            ? undefined
            : replenishDeck(round, getDeckById);
          if (replenishedCardOrder?.length) nextCardId = replenishedCardOrder[0];
          rememberCard(round.deckId, nextCardId);
        }
        dispatch({ type: 'RESUME', now: Date.now(), replenishedCardOrder });
      },
      resetRound,
    }),
    [
      cancelRecording,
      captureIssue,
      continueWithoutVideo,
      currentVideo,
      deleteCurrentVideo,
      disableRecordingForRound,
      dispatch,
      getRecordingTimerEndsAtMs,
      getDeckById,
      isRecording,
      isVideoFinalizing,
      prepareRecording,
      pauseRecording,
      recordOverlayEvent,
      recordingCompleteness,
      resetRound,
      rememberCard,
      resumeRecording,
      retryCapture,
      retryCurrentVideoExport,
      round,
      roundDeck,
      startRecording,
      stopRecording,
    ],
  );

  return (
    <RoundContext.Provider value={value}>
      <RoundCamera
        enabled={cameraEnabled}
        portrait={round.mode === 'pass-n-play'}
        microphoneEnabled={microphoneEnabled}
        onReady={() => {
            cameraReady.current = true;
            cameraReadyResolver.current?.(true);
            cameraReadyResolver.current = null;
        }}
        onError={(error) => {
            warnVideoDiagnostic('camera session failed', error);
            if (recordingActive.current) {
              // The interrupted segment is not valid, but completed segments remain
              // available for export if the player retries or continues without video.
              void cameraRef.current?.cancelRecording().catch((cancelError) =>
                warnVideoDiagnostic('failed camera segment could not be cancelled', cancelError));
              recordingEvents.current = [];
            }
            cameraReady.current = false;
            cameraReadyResolver.current?.(false);
            cameraReadyResolver.current = null;
            setCameraEnabled(false);
            latchCaptureIssue('camera-session-failed');
        }}
        ref={cameraRef}
      />
      {children}
    </RoundContext.Provider>
  );
}

function replenishDeck(
  round: RoundState,
  getDeckById: CatalogSnapshot['getDeckById'],
): string[] | undefined {
  const deck = getDeckById(round.deckId ?? undefined);
  if (!deck) return undefined;
  const cardsById = new Map(deck.cards.map((card) => [card.id, card]));
  const shownThisRound = new Set(
    round.cardOrder
      .slice(0, round.currentCardIndex + 1)
      .flatMap((id) => {
        const card = cardsById.get(id);
        return card ? [cardContentKey(card)] : [];
      }),
  );
  return shuffleAvoidingFirst(
    replenishRoundCardIds(deck.id, deck.cards, shownThisRound),
    round.cardOrder[round.currentCardIndex],
  );
}

export function useRound() {
  const context = useContext(RoundContext);
  if (!context) throw new Error('useRound must be used inside RoundProvider');
  return context;
}

async function cleanupTemporaryFiles(uris: (string | undefined)[]) {
  const { File } = await import('expo-file-system');
  for (const uri of new Set(uris.filter((candidate): candidate is string => !!candidate))) {
    try {
      const file = new File(uri);
      if (file.exists) file.delete();
    } catch {
      // The persisted copy is already safe; temporary cleanup must not discard the result.
    }
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}
