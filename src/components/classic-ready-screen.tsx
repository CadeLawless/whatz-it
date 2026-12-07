import { type Href, useFocusEffect, useIsFocused, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, BackHandler, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LandscapeViewport, useLandscapeDimensions } from '@/components/landscape-viewport';
import {
  RoundReadyCountdown,
  RoundReadyPanel,
  RoundReadyPosition,
} from '@/components/round-ready-panel';
import { useCatalog } from '@/catalog/catalog-provider';
import { type RecordingPreparation, useRound } from '@/game/round-context';
import { canStartReadyIntro } from '@/game/ready-intro-gate';
import { useForeheadPosition } from '@/hooks/use-forehead-position';
import { useRoundTimer } from '@/hooks/use-round-timer';
import { colors, radius, spacing } from '@/theme';
import { triggerRoundHaptic } from '@/utils/round-haptics';
import { useRoundSounds } from '@/video/round-sound-provider';
import type { RoundSoundId } from '@/video/round-sounds';
import { logRoundDiagnostic, warnRoundDiagnostic } from '@/video/video-diagnostics';

const GET_READY_SOUND_MS = 2410;
const READY_TRANSITION_MS = 450;
const AUDIO_STARTUP_GRACE_MS = 1500;

export default function ClassicReadyScreen() {
  const focused = useIsFocused();
  const { catalog } = useCatalog();
  const { height } = useLandscapeDimensions();
  const router = useRouter();
  const {
    cancelRecording,
    disableRecordingForRound,
    isRecording,
    pauseRecording,
    prepareRecording,
    recoverCameraPermission,
    recordOverlayEvent,
    round,
    resetRound,
    resumeRecording,
    startRecording,
  } = useRound();
  // RESET must not erase the outgoing card before its back animation finishes.
  const [deck] = useState(() => catalog.getDeckById(round.deckId ?? undefined));
  const [countdownEndsAt, setCountdownEndsAt] = useState<number | null>(null);
  const [introEndsAt, setIntroEndsAt] = useState<number | null>(null);
  const [appActive, setAppActive] = useState(AppState.currentState === 'active');
  const [orientationSettled, setOrientationSettled] = useState(false);
  const [introComplete, setIntroComplete] = useState(false);
  const [soundsPrepared, setSoundsPrepared] = useState(false);
  const [soundPreparationFailed, setSoundPreparationFailed] = useState(false);
  const [audioStartupGraceElapsed, setAudioStartupGraceComplete] = useState(false);
  const [recordingPreparation, setRecordingPreparation] =
    useState<RecordingPreparation | 'preparing'>('preparing');
  const [cameraRecoveryMessage, setCameraRecoveryMessage] = useState<string | null>(null);
  const [isLeaving, setIsLeaving] = useState(false);
  const launched = useRef(false);
  const mounted = useRef(true);
  const introStarted = useRef(false);
  const operation = useRef(0);
  const leaving = useRef(false);
  const lastCountdownCue = useRef<number | null>(null);
  const previousGateSignature = useRef('');
  const pausedIntroRemaining = useRef<number | null>(null);
  const pausedCountdownRemaining = useRef<number | null>(null);
  const {
    isReady: soundsReady,
    loadTimedOut: soundLoadTimedOut,
    play: playSound,
    prepareForRound,
    stopAll,
    stopIntro,
  } = useRoundSounds();
  const audioStartupGraceComplete = soundsReady || audioStartupGraceElapsed;

  useFocusEffect(useCallback(() => {
    mounted.current = true;
    stopAll();
    const backSubscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (leaving.current || launched.current) return true;
      leaving.current = true;
      operation.current += 1;
      stopAll();
      setIsLeaving(true);
      void cancelRecording().then(() => {
        resetRound();
        if (router.canGoBack()) router.back();
        else if (deck) router.replace(`/deck/${deck.id}` as Href);
        else router.replace('/');
      });
      return true;
    });
    return () => {
      backSubscription.remove();
      mounted.current = false;
      operation.current += 1;
      stopIntro();
      if (!launched.current) void cancelRecording();
    };
  }, [cancelRecording, deck, resetRound, router, stopAll, stopIntro]));
  const foreheadStatus = useForeheadPosition(focused && appActive && !isLeaving && round.status === 'ready');
  const positionReady =
    introComplete || introEndsAt !== null ||
    foreheadStatus === 'ready' ||
    foreheadStatus === 'denied' ||
    foreheadStatus === 'unavailable';
  const motionControlsUnavailable =
    foreheadStatus === 'denied' || foreheadStatus === 'unavailable';
  const recordingPrepared =
    recordingPreparation === 'ready' ||
    recordingPreparation === 'unavailable';
  const handleCountdownSecond = useCallback(
    (remaining: number) => {
      if (!mounted.current || leaving.current || AppState.currentState !== 'active') return;
      if (remaining < 1 || remaining > 3) return;
      if (lastCountdownCue.current === remaining) return;
      lastCountdownCue.current = remaining;
      const currentOperation = operation.current;
      const sound: RoundSoundId =
        remaining === 3 ? 'count-3' : remaining === 2 ? 'count-2' : 'count-1';
      recordOverlayEvent({ kind: 'countdown', text: String(remaining) });
      logRoundDiagnostic('ready countdown cue firing', {
        remaining,
        sound,
        targetEndsAt: countdownEndsAt,
        now: Date.now(),
      });
      void triggerRoundHaptic('initial-countdown', {
        cameraActive: isRecording,
        countdownValue: remaining as 1 | 2 | 3,
      });
      void playSound(sound, () => mounted.current && !leaving.current &&
        operation.current === currentOperation && lastCountdownCue.current === remaining);
    },
    [countdownEndsAt, isRecording, playSound, recordOverlayEvent],
  );
  const handleCountdownExpire = useCallback(() => {
    if (launched.current || !mounted.current || leaving.current || AppState.currentState !== 'active') return;
    if (recordingPreparation === 'ready' && !isRecording) {
      warnRoundDiagnostic('gameplay blocked because recording stopped',
        new Error('Recording was requested but is inactive at round start'));
      operation.current += 1;
      introStarted.current = false;
      setCountdownEndsAt(null);
      setIntroComplete(false);
      setRecordingPreparation('error');
      void cancelRecording();
      return;
    }
    launched.current = true;
    void playSound('round-start');
    logRoundDiagnostic('ready countdown expired; playing round start cue and navigating to game', {
      countdownEndsAt,
      now: Date.now(),
    });
    router.replace('/game' as Href);
  }, [cancelRecording, countdownEndsAt, isRecording, playSound, recordingPreparation, router]);
  const count = useRoundTimer({
    endsAt: countdownEndsAt,
    active: focused && appActive && introComplete && !isLeaving,
    onExpire: handleCountdownExpire,
    onSecond: handleCountdownSecond,
  });

  const beginCountdown = useCallback(() => {
    if (!mounted.current || leaving.current || AppState.currentState !== 'active') return;
    lastCountdownCue.current = null;
    const endsAt = Date.now() + 3000;
    logRoundDiagnostic('get-ready completed; starting absolute 3-2-1 countdown', {
      endsAt,
      now: Date.now(),
    });
    setIntroEndsAt(null);
    setCountdownEndsAt(endsAt);
    setIntroComplete(true);
  }, []);

  useEffect(() => {
    if (!focused || !appActive || introEndsAt === null || introComplete || isLeaving) return;
    const remaining = Math.max(0, introEndsAt - Date.now());
    const timeout = setTimeout(beginCountdown, remaining);
    return () => clearTimeout(timeout);
  }, [focused, appActive, beginCountdown, introComplete, introEndsAt, isLeaving]);

  useEffect(() => {
    if (!focused || !appActive || isLeaving || recordingPreparation !== 'ready' ||
        (introEndsAt === null && countdownEndsAt === null) || isRecording) return;
    warnRoundDiagnostic('recording stopped during ready countdown',
      new Error('Round recording became inactive before gameplay'));
    const timeout = setTimeout(() => {
      operation.current += 1;
      introStarted.current = false;
      setIntroEndsAt(null);
      setCountdownEndsAt(null);
      setIntroComplete(false);
      setRecordingPreparation('error');
      void cancelRecording();
    }, 0);
    return () => clearTimeout(timeout);
  }, [appActive, cancelRecording, countdownEndsAt, focused, introEndsAt,
    isLeaving, isRecording, recordingPreparation]);

  useEffect(() => {
    let previousState = AppState.currentState;
    const subscription = AppState.addEventListener('change', (nextState) => {
      const leftForeground = previousState === 'active' && nextState !== 'active';
      const enteredForeground = previousState !== 'active' && nextState === 'active';
      previousState = nextState;
      if (leftForeground) {
        operation.current += 1;
        // A startup continuation cannot launch audio while backgrounded. If it
        // had not reached the intro timeline, allow a fresh attempt on resume.
        if (introEndsAt === null && !introComplete) introStarted.current = false;
        setAppActive(false);
        if (introEndsAt !== null) {
          pausedIntroRemaining.current = Math.max(0, introEndsAt - Date.now());
          setIntroEndsAt(null);
        }
        if (countdownEndsAt !== null) {
          pausedCountdownRemaining.current = Math.max(0, countdownEndsAt - Date.now());
          setCountdownEndsAt(null);
        }
        void pauseRecording();
      } else if (enteredForeground) {
        const now = Date.now();
        setAppActive(true);
        if (pausedIntroRemaining.current !== null) {
          setIntroEndsAt(now + pausedIntroRemaining.current);
          pausedIntroRemaining.current = null;
        }
        if (pausedCountdownRemaining.current !== null) {
          setCountdownEndsAt(now + pausedCountdownRemaining.current);
          pausedCountdownRemaining.current = null;
        }
        if (introStarted.current) {
          void resumeRecording();
        } else {
          setCameraRecoveryMessage(null);
          setRecordingPreparation('preparing');
          void prepareRecording().then((result) => {
            if (mounted.current && !leaving.current) setRecordingPreparation(result);
          });
        }
      }
    });
    return () => subscription.remove();
  }, [
    countdownEndsAt,
    introEndsAt,
    introComplete,
    pauseRecording,
    prepareRecording,
    recordingPreparation,
    resumeRecording,
  ]);

  useEffect(() => {
    const details = {
      foreheadStatus,
      introComplete,
      introStarted: introStarted.current,
      isLeaving,
      orientationSettled,
      positionReady,
      recordingPreparation,
      recordingPrepared,
      roundStatus: round.status,
      soundLoadTimedOut,
      soundPreparationFailed,
      soundsPrepared,
      soundsReady,
      audioStartupGraceComplete,
    };
    const signature = JSON.stringify(details);
    if (signature === previousGateSignature.current) return;
    previousGateSignature.current = signature;
    logRoundDiagnostic('ready screen gate state changed', details);
  });

  useEffect(() => {
    const timeout = setTimeout(() => {
      logRoundDiagnostic('audio startup grace elapsed; gameplay remains available');
      setAudioStartupGraceComplete(true);
    }, AUDIO_STARTUP_GRACE_MS);
    return () => clearTimeout(timeout);
  }, []);

  useEffect(() => {
    let active = true;
    logRoundDiagnostic('ready screen requesting camera and microphone preparation');
    prepareRecording().then((preparation) => {
      logRoundDiagnostic('ready screen received recording preparation result', {
        active,
        preparation,
      });
      if (active) setRecordingPreparation(preparation);
    });
    return () => {
      active = false;
    };
  }, [prepareRecording]);

  useEffect(() => {
    const timeout = setTimeout(() => {
      logRoundDiagnostic('ready screen orientation transition settled');
      setOrientationSettled(true);
    }, READY_TRANSITION_MS);
    return () => clearTimeout(timeout);
  }, []);

  useEffect(() => {
    if (!focused) return;
    if (!canStartReadyIntro({
      appActive,
      audioStartupGraceComplete,
      introStarted: introStarted.current,
      isLeaving,
      orientationSettled,
      positionReady,
      recordingPrepared,
    })) return;
    introStarted.current = true;
    const currentOperation = operation.current;
    const isCurrent = () => mounted.current && !leaving.current &&
      currentOperation === operation.current && AppState.currentState === 'active';
    logRoundDiagnostic('ready intro gates passed; starting recording before audio', {
      recordingPreparation,
    });
    const startIntro = async () => {
      const started = await startRecording();
      logRoundDiagnostic('ready intro recording start resolved', {
        mounted: mounted.current,
        recordingPreparation,
        started,
      });
      if (!isCurrent()) return;
      if (recordingPreparation === 'ready' && !started) {
        introStarted.current = false;
        setRecordingPreparation('error');
        return;
      }
      // Recording must be active before the first note so Get Ready is present
      // in the saved round video from its beginning.
      if (started) {
        recordOverlayEvent({ kind: 'countdown', text: 'GET READY' });
        logRoundDiagnostic('get-ready overlay attached to recording');

      }
      const introDeadline = Date.now() + GET_READY_SOUND_MS;
      setIntroEndsAt(introDeadline);
      void triggerRoundHaptic('get-ready', { cameraActive: started });
      // Audio session activation and native seeks can remain pending after
      // recording starts. Neither may delay the gameplay countdown.
      void prepareForRound().then(async (rearmed) => {
        if (!isCurrent()) return;
        setSoundsPrepared(rearmed);
        setSoundPreparationFailed(!rearmed);
        logRoundDiagnostic('round audio rearmed after recording start', { rearmed });
        if (Date.now() >= introDeadline) return;
        const played = await playSound('get-ready', () => isCurrent() && Date.now() < introDeadline);
        logRoundDiagnostic('get-ready playback request completed', {
          mounted: mounted.current,
          played,
        });
        if (!played && isCurrent()) {
          warnRoundDiagnostic(
            'get-ready live playback did not start; continuing round intro',
            new Error('Player rejected playback'),
          );
        }
      }).catch((error) => {
        if (isCurrent()) warnRoundDiagnostic('round intro audio failed', error);
      });
    };
    void startIntro();
  }, [
    focused,
    isLeaving,
    appActive,
    audioStartupGraceComplete,
    orientationSettled,
    playSound,
    positionReady,
    prepareForRound,
    recordOverlayEvent,
    recordingPreparation,
    recordingPrepared,
    startRecording,
  ]);

  useEffect(() => {
    if (isLeaving) return;

    if (!deck || round.status === 'idle') {
      logRoundDiagnostic('ready screen redirecting to home', { hasDeck: !!deck, roundStatus: round.status });
      router.replace('/');
      return;
    }

    if (round.status === 'playing' || round.status === 'feedback') {
      logRoundDiagnostic('ready screen redirecting to active game', { roundStatus: round.status });
      router.replace('/game' as Href);
      return;
    }

    if (round.status === 'finished') {
      logRoundDiagnostic('ready screen redirecting to results', { roundStatus: round.status });
      router.replace('/results' as Href);
      return;
    }

  }, [deck, isLeaving, round.status, router]);

  if (!deck) return null;

  const countSize = Math.max(92, Math.min(138, height * 0.34));

  const handleRetryCamera = async () => {
    if (leaving.current) return;
    const currentOperation = ++operation.current;
    introStarted.current = false;
    setIntroEndsAt(null);
    setCountdownEndsAt(null);
    setIntroComplete(false);
    logRoundDiagnostic('manual camera retry requested');
    await cancelRecording();
    if (!mounted.current || leaving.current || currentOperation !== operation.current) return;
    setCameraRecoveryMessage(null);
    const recovery = await recoverCameraPermission();
    if (!mounted.current || leaving.current || currentOperation !== operation.current) return;
    if (recovery === 'settings-opened') {
      setCameraRecoveryMessage('Turn on Camera access in Settings, then return to WHATZ IT.');
      return;
    }
    if (recovery === 'settings-error') {
      setCameraRecoveryMessage('Settings could not be opened. Open this app in device Settings and turn on Camera access.');
      return;
    }
    if (recovery === 'denied') {
      setRecordingPreparation('permission-denied');
      return;
    }
    setRecordingPreparation('preparing');
    const preparation = await prepareRecording();
    if (mounted.current && !leaving.current && currentOperation === operation.current) {
      setRecordingPreparation(preparation);
    }
  };

  const handlePlayWithoutVideo = async () => {
    if (leaving.current) return;
    const currentOperation = ++operation.current;
    introStarted.current = false;
    setIntroEndsAt(null);
    setCountdownEndsAt(null);
    setIntroComplete(false);
    await disableRecordingForRound();
    if (mounted.current && !leaving.current && currentOperation === operation.current) {
      setRecordingPreparation('unavailable');
    }
  };

  const handleCancel = async () => {
    leaving.current = true;
    operation.current += 1;
    stopAll();
    setIsLeaving(true);
    await cancelRecording();
    resetRound();
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace(`/deck/${deck.id}` as Href);
    }
  };

  return (
    <View style={styles.captureRoot}>
      <LandscapeViewport>
        <SafeAreaView edges={[]} style={styles.safeArea}>
          <StatusBar hidden animated={false} />
          <RoundReadyPanel
            closeAccessibilityLabel="Cancel round"
            closeDisabled={isLeaving || !orientationSettled}
            deckTitle={deck.title}
            isRecording={isRecording}
            notice={
              soundLoadTimedOut || soundPreparationFailed
                ? 'Sound is recovering. The round will continue.'
                : undefined
            }
            onClose={handleCancel}
            recordingIndicatorPosition={motionControlsUnavailable ? 'top-left' : 'bottom-left'}
          >
              {recordingPreparation === 'error' || recordingPreparation.startsWith('permission-') ? (
                <>
                  <Text style={styles.positionTitle}>CAMERA NOT READY</Text>
                  <Text style={styles.instructions}>
                    {cameraRecoveryMessage ?? 'The round will wait so your full video is not missed.'}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    onPress={handleRetryCamera}
                    style={styles.manualButton}
                  >
                    <Text style={styles.manualButtonText}>RETRY CAMERA</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void handlePlayWithoutVideo()}
                    style={styles.skipVideoButton}
                  >
                    <Text style={styles.skipVideoButtonText}>PLAY WITHOUT VIDEO</Text>
                  </Pressable>
                </>
              ) : positionReady ? (
                <>
                  {introComplete ? (
                    <RoundReadyCountdown fontSize={countSize} value={count} />
                  ) : (
                    <RoundReadyCountdown fontSize={countSize} value="GET READY" />
                  )}
                </>
              ) : (
                <RoundReadyPosition title={getPositionMessage(foreheadStatus)} />
              )}
          </RoundReadyPanel>
        </SafeAreaView>
      </LandscapeViewport>
    </View>
  );
}

function getPositionMessage(status: ReturnType<typeof useForeheadPosition>) {
  switch (status) {
    case 'checking':
      return 'Checking device motion...';
    case 'waiting':
      return 'Place on forehead';
    case 'ready':
      return 'Ready';
    case 'denied':
      return 'Motion access is off';
    case 'unavailable':
      return 'Motion detection is unavailable';
  }
}

const styles = StyleSheet.create({
  captureRoot: { flex: 1, backgroundColor: colors.surface },
  safeArea: {
    flex: 1,
    padding: 16,
    overflow: 'hidden',
    backgroundColor: colors.surface,
  },
  positionTitle: {
    color: colors.white,
    fontSize: 46,
    lineHeight: 52,
    fontFamily: 'Inter_900Black',
    fontWeight: '900',
    textAlign: 'center',
    textTransform: 'uppercase',
  },
  instructions: {
    color: colors.white,
    fontSize: 21,
    lineHeight: 28,
    fontFamily: 'Inter_400Regular',
    fontWeight: '400',
    textAlign: 'center',
    marginTop: spacing.md,
    maxWidth: 520,
  },
  manualButton: {
    marginTop: spacing.lg,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderRadius: radius.pill,
    backgroundColor: colors.surface,
  },
  manualButtonText: { color: '#000000', fontSize: 12, fontFamily: 'Inter_900Black', fontWeight: '900', letterSpacing: 1.2 },
  skipVideoButton: { marginTop: spacing.md, paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  skipVideoButtonText: { color: colors.white, fontSize: 11, fontFamily: 'Inter_900Black', fontWeight: '900', letterSpacing: 1.1 },
  soundNotice: {
    position: 'absolute',
    right: spacing.lg,
    bottom: spacing.md,
    left: spacing.lg,
    alignItems: 'center',
  },
  soundNoticeText: {
    color: colors.white,
    fontSize: 12,
    fontFamily: 'Inter_700Bold',
    fontWeight: '700',
    textAlign: 'center',
  },
});
