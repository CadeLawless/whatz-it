import { useEventListener } from 'expo';
import { type AudioPlayer, setAudioModeAsync, useAudioPlayer } from 'expo-audio';
import { Image, type ImageRef } from 'expo-image';
import { NavigationBar } from 'expo-navigation-bar';
import { StatusBar } from 'expo-status-bar';
import {
  useVideoPlayer,
  type VideoPlayer,
  type VideoThumbnail,
  VideoView,
} from 'expo-video';
import { type PropsWithChildren, useEffect, useMemo, useRef, useState } from 'react';
import {
  type GestureResponderEvent,
  Modal,
  Platform,
  Pressable,
  type StyleProp,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { captureRef } from 'react-native-view-shot';

import { ConfirmationPrompt } from '@/components/confirmation-prompt';
import { CircularCloseButton } from '@/components/circular-close-button';
import { LandscapeViewport } from '@/components/landscape-viewport';
import { formatRoundClock } from '@/game/round-duration';
import { colors, radius, spacing } from '@/theme';
import { getClockwiseLandscapeInsets } from '@/utils/clockwise-landscape-insets';
import {
  storeRoundVideoThumbnail,
  type RoundVideo,
  type RoundVideoEvent,
} from '@/video/round-videos';
import {
  flushRoundDiagnostics,
  logVideoDiagnostic,
  warnVideoDiagnostic,
} from '@/video/video-diagnostics';

export type VideoSaveNotice = {
  title: string;
  message: string;
};

type RoundVideoPlayerProps = {
  video: RoundVideo;
  style?: StyleProp<ViewStyle>;
  isSaving?: boolean;
  saveDisabled?: boolean;
  staticThumbnail?: boolean;
  suspending?: boolean;
  thumbnailSource?: ImageRef;
  onThumbnailReady?: () => void;
  onSave?: (video: RoundVideo) => Promise<VideoSaveNotice>;
};

type ActiveRoundVideoPlayerProps = RoundVideoPlayerProps & {
  autoOpen?: boolean;
  hideCollapsed?: boolean;
  onExpandedClose?: () => void;
};

type PendingScrubCompletion = {
  session: number;
  shouldResume: boolean;
  targetTime: number;
};

const SCRUB_PREVIEW_INTERVAL_MS = 90;
const SCRUB_SETTLE_FALLBACK_MS = 220;
const SCRUB_SETTLE_TOLERANCE_SECONDS = 0.15;
const SCRUB_TAP_MOVEMENT_THRESHOLD = 4;
let thumbnailGenerationQueue: Promise<void> = Promise.resolve();

function enqueueThumbnailGeneration<T>(generate: () => Promise<T>) {
  const queued = thumbnailGenerationQueue.then(generate, generate);
  thumbnailGenerationQueue = queued.then(
    () => undefined,
    () => undefined,
  );
  return queued;
}

export function RoundVideoPlayer(props: RoundVideoPlayerProps) {
  const {
    onThumbnailReady,
    staticThumbnail = false,
    style,
    thumbnailSource,
    video,
  } = props;
  const [playerOpen, setPlayerOpen] = useState(false);
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const portrait = video.resultSnapshot?.mode === 'pass-n-play';

  if (!staticThumbnail || (!thumbnailSource && !video.thumbnailUri) || thumbnailFailed) {
    return <ActiveRoundVideoPlayer {...props} />;
  }

  return (
    <>
      <View style={[styles.frame, portrait && styles.portraitFrame, style]}>
        <Image
          cachePolicy="memory-disk"
          contentFit={portrait ? 'contain' : 'cover'}
          onDisplay={onThumbnailReady}
          onError={() => setThumbnailFailed(true)}
          priority="high"
          source={thumbnailSource ?? { uri: video.thumbnailUri! }}
          style={StyleSheet.absoluteFill}
          transition={0}
        />
        <View pointerEvents="none" style={styles.thumbnailPlayBadge}>
          <Text style={styles.thumbnailPlayIcon}>{'\u25B6'}</Text>
        </View>
        <Pressable
          accessibilityHint="Opens a larger player with sound"
          accessibilityLabel="Watch round video"
          accessibilityRole="button"
          onPress={() => setPlayerOpen(true)}
          style={StyleSheet.absoluteFill}
        />
      </View>
      {playerOpen && (
        <ActiveRoundVideoPlayer
          {...props}
          autoOpen
          hideCollapsed
          onExpandedClose={() => setPlayerOpen(false)}
        />
      )}
    </>
  );
}

function ActiveRoundVideoPlayer({
  video,
  style,
  isSaving = false,
  saveDisabled = false,
  staticThumbnail = false,
  suspending = false,
  onThumbnailReady,
  onSave,
  autoOpen = false,
  hideCollapsed = false,
  onExpandedClose,
}: ActiveRoundVideoPlayerProps) {
  const insets = useSafeAreaInsets();
  const portrait = video.resultSnapshot?.mode === 'pass-n-play';
  const [expanded, setExpanded] = useState(false);
  const [saveNotice, setSaveNotice] = useState<VideoSaveNotice | null>(null);
  const [isPlaying, setIsPlaying] = useState(!staticThumbnail);
  const [thumbnail, setThumbnail] = useState<VideoThumbnail | null>(null);
  const [duration, setDuration] = useState(0);
  const [progressWidth, setProgressWidth] = useState(0);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const [videoSize, setVideoSize] = useState(portrait ? { width: 9, height: 16 } : { width: 16, height: 9 });
  // Play the same finished file that is retained in app storage and saved to the media library.
  const playbackUri = video.exportUri ?? video.uri;
  const expandedRef = useRef(false);
  const previousVideoTime = useRef(0);
  const thumbnailTimeRef = useRef(0);
  const controlsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isScrubbingRef = useRef(false);
  const wasPlayingBeforeScrubRef = useRef(false);
  const scrubStartAxisRef = useRef(0);
  const scrubStartTimeRef = useRef(0);
  const scrubLatestTimeRef = useRef(0);
  const scrubMovementRef = useRef(0);
  const scrubLastPreviewAtRef = useRef(0);
  const scrubPreviewCountRef = useRef(0);
  const scrubPreviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrubCompletionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingScrubCompletionRef = useRef<PendingScrubCompletion | null>(null);
  const scrubSessionRef = useRef(0);
  const lastPlayerStatusRef = useRef('created');
  const thumbnailGenerationQueuedRef = useRef(false);
  const thumbnailReadyNotifiedRef = useRef(false);
  const thumbnailCaptureRef = useRef<View>(null);
  const thumbnailPersistenceStartedRef = useRef(false);
  const autoOpenPendingRef = useRef(autoOpen);
  const [currentTime, setCurrentTime] = useState(0);
  const separateAudioUri = playbackUri === video.uri ? video.audioUri : undefined;
  const separateAudio = useAudioPlayer(separateAudioUri ?? null);
  const player = useVideoPlayer(playbackUri, (instance) => {
    instance.loop = true;
    instance.muted = !!separateAudioUri;
    instance.timeUpdateEventInterval = 0.1;
    if (!staticThumbnail) instance.play();
  });

  const notifyThumbnailReady = () => {
    if (!staticThumbnail || thumbnailReadyNotifiedRef.current) return;
    thumbnailReadyNotifiedRef.current = true;
    onThumbnailReady?.();
  };

  const handleThumbnailLoad = () => {
    if (!staticThumbnail) return;
    notifyThumbnailReady();
  };

  useEffect(() => {
    if (
      !staticThumbnail ||
      video.thumbnailUri ||
      !thumbnail ||
      Platform.OS === 'web' ||
      thumbnailPersistenceStartedRef.current
    ) {
      return;
    }
    thumbnailPersistenceStartedRef.current = true;

    // The effect runs after the generated native image has committed. Two
    // frames give the native image view time to draw before it is captured.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        void captureRef(thumbnailCaptureRef, {
          format: 'jpg',
          quality: 0.82,
          result: 'tmpfile',
        })
          .then((temporaryUri) => storeRoundVideoThumbnail(video.id, temporaryUri))
          .catch((error) => {
            warnVideoDiagnostic('round thumbnail persistence failed', error, {
              videoId: video.id,
            });
          });
      });
    });
  }, [staticThumbnail, thumbnail, video.id, video.thumbnailUri]);

  useEffect(() => {
    if (!suspending) return;
    expandedRef.current = false;
    player.pause();
    pauseAudioPlayer(separateAudio);
  }, [player, separateAudio, suspending]);

  useEffect(() => {
    logVideoDiagnostic('player mounted', {
      exportStatus: video.exportStatus,
      hasSeparateAudio: !!separateAudioUri,
      playbackIncludesOverlays: video.playbackIncludesOverlays ?? false,
      staticThumbnail,
      videoId: video.id,
    });
    return () => {
      logVideoDiagnostic('player unmounted', {
        expanded: expandedRef.current,
        playerStatus: lastPlayerStatusRef.current,
        videoId: video.id,
      });
      flushRoundDiagnostics();
    };
  }, [
    player,
    separateAudioUri,
    staticThumbnail,
    video.exportStatus,
    video.id,
    video.playbackIncludesOverlays,
  ]);

  useEventListener(player, 'statusChange', ({ error, oldStatus, status }) => {
    lastPlayerStatusRef.current = status;
    const details = {
      errorMessage: error?.message,
      expanded: expandedRef.current,
      oldStatus,
      status,
      videoId: video.id,
    };
    if (status === 'error') {
      notifyThumbnailReady();
      warnVideoDiagnostic(
        'player status changed to error',
        error?.message ?? 'Unknown player error',
        details,
      );
      flushRoundDiagnostics();
      return;
    }
    logVideoDiagnostic('player status changed', details);
    if (status === 'readyToPlay') flushRoundDiagnostics();
  });

  useEventListener(player, 'timeUpdate', ({ currentTime: nextTime }) => {
    if (isScrubbingRef.current) return;
    const pendingCompletion = pendingScrubCompletionRef.current;
    if (pendingCompletion) {
      if (
        Math.abs(nextTime - pendingCompletion.targetTime) >
        SCRUB_SETTLE_TOLERANCE_SECONDS
      ) {
        return;
      }
      if (scrubCompletionTimerRef.current !== null) {
        clearTimeout(scrubCompletionTimerRef.current);
        scrubCompletionTimerRef.current = null;
      }
      pendingScrubCompletionRef.current = null;
      setCurrentTime(pendingCompletion.targetTime);
      previousVideoTime.current = pendingCompletion.targetTime;
      logVideoDiagnostic('scrub settled', {
        actualTime: nextTime,
        resumed: pendingCompletion.shouldResume,
        targetTime: pendingCompletion.targetTime,
        via: 'time-update',
      });
      if (pendingCompletion.shouldResume && expandedRef.current) player.play();
      return;
    }
    setCurrentTime(nextTime);
    if (!expandedRef.current || !separateAudioUri) return;
    const looped = nextTime + 0.5 < previousVideoTime.current;
    previousVideoTime.current = nextTime;
    const drift = Math.abs(separateAudio.currentTime - nextTime);
    if (looped || drift > 0.35) {
      void separateAudio
        .seekTo(nextTime)
        .then(() => {
          if (expandedRef.current && looped) separateAudio.play();
        })
        .catch(() => undefined);
    }
  });

  useEventListener(player, 'playingChange', ({ isPlaying }) => {
    setIsPlaying(isPlaying);
    if (!expandedRef.current || !separateAudioUri) return;
    if (isPlaying) {
      void separateAudio.seekTo(player.currentTime).then(() => separateAudio.play()).catch(() => undefined);
    } else {
      pauseAudioPlayer(separateAudio);
    }
  });

  useEventListener(player, 'sourceLoad', ({
    availableAudioTracks,
    availableVideoTracks,
    duration,
    videoSource,
  }) => {
    setDuration(duration);
    if (staticThumbnail) {
      // A frame near the beginning is substantially cheaper to extract from a
      // legacy recording than seeking deep into a full round.
      const thumbnailTime = Math.min(duration * 0.25, 1);
      thumbnailTimeRef.current = thumbnailTime;
      player.pause();
      seekVideoPlayer(player, thumbnailTime);
      setCurrentTime(thumbnailTime);
      previousVideoTime.current = thumbnailTime;
      if (video.thumbnailUri) {
        // The persisted image is rendered immediately and reports readiness on load.
      } else if (Platform.OS !== 'web' && !thumbnailGenerationQueuedRef.current) {
        thumbnailGenerationQueuedRef.current = true;
        const queuedAt = Date.now();
        logVideoDiagnostic('round thumbnail generation queued', {
          thumbnailTime,
          videoId: video.id,
        });
        void enqueueThumbnailGeneration(() => {
          logVideoDiagnostic('round thumbnail generation started', {
            queueWaitMs: Date.now() - queuedAt,
            thumbnailTime,
            videoId: video.id,
          });
          return player.generateThumbnailsAsync(thumbnailTime, { maxWidth: 720 });
        })
          .then(([generatedThumbnail]) => {
            logVideoDiagnostic('round thumbnail generation completed', {
              elapsedMs: Date.now() - queuedAt,
              generated: !!generatedThumbnail,
              videoId: video.id,
            });
            setThumbnail(generatedThumbnail ?? null);
            // Generation already returns a decoded native image reference. Do
            // not wait for an Image event that iOS does not emit for this source.
            notifyThumbnailReady();
          })
          .catch((error) => {
            warnVideoDiagnostic('round thumbnail generation failed', error, {
              elapsedMs: Date.now() - queuedAt,
              videoId: video.id,
            });
            setThumbnail(null);
            notifyThumbnailReady();
          });
      } else {
        notifyThumbnailReady();
      }
    }
    const videoTrack = availableVideoTracks[0];
    if (videoTrack?.size.width > 0 && videoTrack.size.height > 0) {
      setVideoSize(videoTrack.size);
    }
    logVideoDiagnostic('player source loaded', {
      audioTrackCount: availableAudioTracks.length,
      audioTracks: availableAudioTracks,
      availableVideoTracks,
      exportUri: video.exportUri,
      playbackIncludesOverlays: video.playbackIncludesOverlays ?? false,
      playbackUri,
      separateAudioUri,
      videoSource,
    });
    flushRoundDiagnostics();
    if (autoOpenPendingRef.current) {
      autoOpenPendingRef.current = false;
      requestAnimationFrame(() => void openExpanded());
    }
  });

  const event = useMemo(
    () => getEventAtTime(video.events ?? [], currentTime * 1000),
    [currentTime, video.events],
  );
  const playbackProgress = duration > 0 ? Math.min(1, Math.max(0, currentTime / duration)) : 0;
  const videoFrame = useMemo(
    () => getContainedVideoFrame(containerSize, videoSize),
    [containerSize, videoSize],
  );
  const playbackInsets = portrait ? insets : getClockwiseLandscapeInsets(insets);

  const clearControlsTimer = () => {
    if (controlsTimer.current === null) return;
    clearTimeout(controlsTimer.current);
    controlsTimer.current = null;
  };

  const clearScrubPreviewTimer = () => {
    if (scrubPreviewTimerRef.current === null) return;
    clearTimeout(scrubPreviewTimerRef.current);
    scrubPreviewTimerRef.current = null;
  };

  const clearScrubCompletion = () => {
    if (scrubCompletionTimerRef.current !== null) {
      clearTimeout(scrubCompletionTimerRef.current);
      scrubCompletionTimerRef.current = null;
    }
    pendingScrubCompletionRef.current = null;
  };

  const scheduleControlsHide = () => {
    clearControlsTimer();
    controlsTimer.current = setTimeout(() => {
      setControlsVisible(false);
      controlsTimer.current = null;
    }, 3000);
  };

  const showControls = () => {
    setControlsVisible(true);
    scheduleControlsHide();
  };

  const toggleControls = () => {
    if (controlsVisible) {
      clearControlsTimer();
      setControlsVisible(false);
    } else {
      showControls();
    }
  };

  useEffect(
    () => () => {
      if (controlsTimer.current !== null) clearTimeout(controlsTimer.current);
      if (scrubPreviewTimerRef.current !== null) clearTimeout(scrubPreviewTimerRef.current);
      if (scrubCompletionTimerRef.current !== null) {
        clearTimeout(scrubCompletionTimerRef.current);
      }
    },
    [],
  );

  async function openExpanded() {
    const startTime = staticThumbnail ? 0 : player.currentTime;
    logVideoDiagnostic('expanded player open requested', {
      hasSeparateAudio: !!separateAudioUri,
      playerStatus: player.status,
      startTime,
      staticThumbnail,
      videoId: video.id,
    });
    flushRoundDiagnostics();

    try {
      expandedRef.current = true;
      if (staticThumbnail) {
        player.pause();
        seekVideoPlayer(player, 0);
        setCurrentTime(0);
      }
      previousVideoTime.current = startTime;
      setExpanded(true);
      showControls();
      try {
        await setPlaybackAudioMode();
        logVideoDiagnostic('expanded player audio mode configured', { videoId: video.id });
      } catch (error) {
        warnVideoDiagnostic('expanded player audio mode configuration failed', error, {
          videoId: video.id,
        });
      }
      if (separateAudioUri) {
        setPlayerMuted(player, true);
        try {
          await separateAudio.seekTo(startTime);
        } catch (error) {
          warnVideoDiagnostic('expanded player separate audio seek failed', error, {
            startTime,
            videoId: video.id,
          });
        }
        separateAudio.play();
        if (staticThumbnail) player.replay();
        else player.play();
      } else {
        enablePlayerAudio(player);
        if (staticThumbnail) player.replay();
      }
      logVideoDiagnostic('expanded player playback invoked', {
        playerStatus: player.status,
        startTime,
        videoId: video.id,
      });
      flushRoundDiagnostics();
    } catch (error) {
      warnVideoDiagnostic('expanded player open failed', error, {
        playerStatus: player.status,
        startTime,
        videoId: video.id,
      });
      expandedRef.current = false;
      pauseAudioPlayer(separateAudio);
      setPlayerMuted(player, true);
      setExpanded(false);
      onExpandedClose?.();
      restoreAppAudioMode();
      flushRoundDiagnostics();
    }
  }

  const closeExpanded = () => {
    logVideoDiagnostic('expanded player close requested', {
      currentTime: player.currentTime,
      playerStatus: player.status,
      videoId: video.id,
    });
    flushRoundDiagnostics();
    clearControlsTimer();
    clearScrubPreviewTimer();
    clearScrubCompletion();
    isScrubbingRef.current = false;
    setPlayerScrubbingMode(player, false);
    setPlayerSeekTolerance(player, 0);
    expandedRef.current = false;
    pauseAudioPlayer(separateAudio);
    setPlayerMuted(player, true);
    if (staticThumbnail) {
      player.pause();
      seekVideoPlayer(player, thumbnailTimeRef.current);
      setCurrentTime(thumbnailTimeRef.current);
      previousVideoTime.current = thumbnailTimeRef.current;
    } else {
      player.play();
    }
    setExpanded(false);
    onExpandedClose?.();
    restoreAppAudioMode();
  };

  const saveFromPlayer = async () => {
    if (!onSave || isSaving || saveDisabled) return;
    const notice = await onSave(video);
    setSaveNotice(notice);
  };

  const togglePlayback = () => {
    showControls();
    if (isPlaying) {
      player.pause();
    } else {
      player.play();
    }
  };

  const seekTo = (time: number) => {
    showControls();
    const nextTime = Math.max(0, Math.min(duration, time));
    seekVideoPlayer(player, nextTime);
    setCurrentTime(nextTime);
    if (separateAudioUri) {
      void separateAudio.seekTo(nextTime).catch(() => undefined);
    }
  };

  const getTappedProgressTime = (event: GestureResponderEvent) => {
    if (duration <= 0 || progressWidth <= 0) return null;
    const progress = Math.min(1, Math.max(0, event.nativeEvent.locationX / progressWidth));
    return progress * duration;
  };

  const queueScrubPreview = (nextTime: number) => {
    scrubLatestTimeRef.current = nextTime;
    const elapsed = Date.now() - scrubLastPreviewAtRef.current;
    if (elapsed >= SCRUB_PREVIEW_INTERVAL_MS) {
      clearScrubPreviewTimer();
      scrubLastPreviewAtRef.current = Date.now();
      scrubPreviewCountRef.current += 1;
      seekVideoPlayer(player, nextTime);
      return;
    }
    if (scrubPreviewTimerRef.current !== null) return;
    scrubPreviewTimerRef.current = setTimeout(() => {
      scrubPreviewTimerRef.current = null;
      if (!isScrubbingRef.current) return;
      scrubLastPreviewAtRef.current = Date.now();
      scrubPreviewCountRef.current += 1;
      seekVideoPlayer(player, scrubLatestTimeRef.current);
    }, SCRUB_PREVIEW_INTERVAL_MS - elapsed);
  };

  const updateScrubTarget = (nextTime: number, preview: boolean) => {
    scrubLatestTimeRef.current = nextTime;
    setCurrentTime(nextTime);
    previousVideoTime.current = nextTime;
    if (preview) queueScrubPreview(nextTime);
  };

  const getDraggedProgressTime = (event: GestureResponderEvent) => {
    if (duration <= 0 || progressWidth <= 0) return null;
    const movement = getScrubAxisPosition(event, portrait) - scrubStartAxisRef.current;
    scrubMovementRef.current = Math.max(scrubMovementRef.current, Math.abs(movement));
    return clampTime(
      scrubStartTimeRef.current + (movement / progressWidth) * duration,
      duration,
    );
  };

  const moveScrubbing = (event: GestureResponderEvent) => {
    if (!isScrubbingRef.current) return;
    const nextTime = getDraggedProgressTime(event);
    if (nextTime !== null) updateScrubTarget(nextTime, true);
  };

  const startScrubbing = (event: GestureResponderEvent) => {
    if (duration <= 0 || progressWidth <= 0) return;
    clearControlsTimer();
    clearScrubPreviewTimer();
    const pendingResume = pendingScrubCompletionRef.current?.shouldResume;
    clearScrubCompletion();
    setControlsVisible(true);
    wasPlayingBeforeScrubRef.current = pendingResume ?? player.playing;
    scrubStartAxisRef.current = getScrubAxisPosition(event, portrait);
    scrubStartTimeRef.current = portrait
      ? (getTappedProgressTime(event) ?? clampTime(player.currentTime, duration))
      : clampTime(player.currentTime, duration);
    scrubLatestTimeRef.current = scrubStartTimeRef.current;
    scrubMovementRef.current = 0;
    scrubLastPreviewAtRef.current = 0;
    scrubPreviewCountRef.current = 0;
    isScrubbingRef.current = true;
    player.pause();
    setPlayerScrubbingMode(player, true);
    setPlayerSeekTolerance(player, 0.1);
    pauseAudioPlayer(separateAudio);
    setCurrentTime(scrubStartTimeRef.current);
    previousVideoTime.current = scrubStartTimeRef.current;
    logVideoDiagnostic('scrub started', {
      axis: scrubStartAxisRef.current,
      startTime: scrubStartTimeRef.current,
      wasPlaying: wasPlayingBeforeScrubRef.current,
    });
  };

  const finishScrubbing = (event: GestureResponderEvent) => {
    if (!isScrubbingRef.current) return;
    const draggedTime = getDraggedProgressTime(event);
    const tappedTime = getTappedProgressTime(event);
    const nextTime =
      scrubMovementRef.current < SCRUB_TAP_MOVEMENT_THRESHOLD
        ? (tappedTime ?? scrubLatestTimeRef.current)
        : (draggedTime ?? scrubLatestTimeRef.current);
    const shouldResume = wasPlayingBeforeScrubRef.current;
    clearScrubPreviewTimer();
    isScrubbingRef.current = false;
    setPlayerScrubbingMode(player, false);
    setPlayerSeekTolerance(player, 0);
    updateScrubTarget(nextTime, false);

    const session = scrubSessionRef.current + 1;
    scrubSessionRef.current = session;
    pendingScrubCompletionRef.current = { session, shouldResume, targetTime: nextTime };
    seekVideoPlayer(player, nextTime);
    logVideoDiagnostic('scrub finished', {
      movement: scrubMovementRef.current,
      previewSeekCount: scrubPreviewCountRef.current,
      shouldResume,
      targetTime: nextTime,
      usedTapPosition: scrubMovementRef.current < SCRUB_TAP_MOVEMENT_THRESHOLD,
    });

    if (separateAudioUri) {
      void separateAudio.seekTo(nextTime).catch(() => undefined);
    }
    scrubCompletionTimerRef.current = setTimeout(() => {
      const pendingCompletion = pendingScrubCompletionRef.current;
      if (!pendingCompletion || pendingCompletion.session !== session) return;
      scrubCompletionTimerRef.current = null;
      pendingScrubCompletionRef.current = null;
      seekVideoPlayer(player, pendingCompletion.targetTime);
      setCurrentTime(pendingCompletion.targetTime);
      previousVideoTime.current = pendingCompletion.targetTime;
      logVideoDiagnostic('scrub settled', {
        resumed: pendingCompletion.shouldResume,
        targetTime: pendingCompletion.targetTime,
        via: 'fallback',
      });
      if (pendingCompletion.shouldResume && expandedRef.current) player.play();
    }, SCRUB_SETTLE_FALLBACK_MS);
    scheduleControlsHide();
  };

  return (
    <>
      {!expanded && !hideCollapsed && (
        <View style={[styles.frame, portrait && styles.portraitFrame, style]}>
          {video.thumbnailUri || thumbnail ? (
            <View
              collapsable={false}
              ref={thumbnailCaptureRef}
              style={portrait ? styles.portraitThumbnailCapture : StyleSheet.absoluteFill}
            >
              <Image
                contentFit={portrait ? 'contain' : 'cover'}
                onError={notifyThumbnailReady}
                onDisplay={handleThumbnailLoad}
                source={video.thumbnailUri ? { uri: video.thumbnailUri } : thumbnail}
                style={StyleSheet.absoluteFill}
              />
              {!video.thumbnailUri && !video.playbackIncludesOverlays && (
                <PlaybackOverlay currentTimeMs={currentTime * 1000} event={event} compact />
              )}
            </View>
          ) : !suspending ? (
            <VideoView
              contentFit={portrait ? 'contain' : 'cover'}
              nativeControls={false}
              player={player}
              style={StyleSheet.absoluteFill}
              surfaceType="textureView"
            />
          ) : null}
          {!video.thumbnailUri && !thumbnail && !video.playbackIncludesOverlays && (
            <PlaybackOverlay currentTimeMs={currentTime * 1000} event={event} compact />
          )}
          {staticThumbnail && (
            <View pointerEvents="none" style={styles.thumbnailPlayBadge}>
              <Text style={styles.thumbnailPlayIcon}>{'\u25B6'}</Text>
            </View>
          )}
          <Pressable
            accessibilityHint="Opens a larger player with sound"
            accessibilityLabel="Watch round video"
            accessibilityRole="button"
            onPress={() => void openExpanded()}
            style={StyleSheet.absoluteFill}
          />
        </View>
      )}

      {Platform.OS === 'android' && expanded && <NavigationBar hidden />}
      <Modal
        animationType="fade"
        navigationBarTranslucent
        onRequestClose={() => (saveNotice ? setSaveNotice(null) : closeExpanded())}
        statusBarTranslucent
        supportedOrientations={['portrait']}
        visible={expanded}
      >
        <PlaybackViewport portrait={portrait}>
          <View style={styles.modalRoot}>
            <StatusBar hidden animated={false} />
            <View
              onLayout={(layoutEvent) => {
                const { width, height } = layoutEvent.nativeEvent.layout;
                setContainerSize({ width, height });
              }}
              style={[
                styles.expandedFrame,
                {
                  marginTop: playbackInsets.top,
                  marginRight: playbackInsets.right,
                  marginBottom: playbackInsets.bottom,
                  marginLeft: playbackInsets.left,
                },
              ]}
            >
              <VideoView
                contentFit="contain"
                nativeControls={false}
                player={player}
                style={StyleSheet.absoluteFill}
                surfaceType="textureView"
              />
              <View
                style={[
                  styles.videoChrome,
                  {
                    height: videoFrame.height,
                    left: videoFrame.x,
                    top: videoFrame.y,
                    width: videoFrame.width,
                  },
                ]}
              >
                <Pressable
                  accessibilityLabel={controlsVisible ? 'Hide video controls' : 'Show video controls'}
                  accessibilityRole="button"
                  onPress={toggleControls}
                  style={StyleSheet.absoluteFill}
                />
                {!video.playbackIncludesOverlays && (
                  <PlaybackOverlay currentTimeMs={currentTime * 1000} event={event} />
                )}
                <View
                  style={[styles.playerActions, { left: spacing.md, top: spacing.md }]}
                >
                  {onSave && (
                    <Pressable
                      accessibilityLabel="Download video to device"
                      accessibilityRole="button"
                      accessibilityState={{ busy: isSaving, disabled: isSaving || saveDisabled }}
                      disabled={isSaving || saveDisabled}
                      onPress={() => void saveFromPlayer()}
                      style={({ pressed }) => [
                        styles.playerActionButton,
                        styles.downloadButton,
                        pressed && !isSaving && !saveDisabled && styles.pressed,
                        (isSaving || saveDisabled) && styles.disabled,
                      ]}
                    >
                      <Text style={styles.downloadButtonText}>
                        {video.exportStatus === 'failed'
                          ? 'EXPORT FAILED'
                          : saveDisabled
                            ? 'PREPARING...'
                            : isSaving
                              ? 'SAVING...'
                              : 'DOWNLOAD'}
                      </Text>
                    </Pressable>
                  )}
                </View>
                <CircularCloseButton
                  accessibilityLabel="Close video"
                  onPress={closeExpanded}
                  style={[
                    styles.closeButtonPosition,
                    { right: spacing.md, top: spacing.md },
                  ]}
                />
                {controlsVisible && (
                  <View
                    style={[
                      styles.playbackControls,
                      { left: spacing.md, right: spacing.md },
                    ]}
                  >
                    <Pressable
                      accessibilityLabel={isPlaying ? 'Pause video' : 'Play video'}
                      accessibilityRole="button"
                      onPress={togglePlayback}
                      style={({ pressed }) => [styles.playPauseButton, pressed && styles.pressed]}
                    >
                      <Text style={styles.playPauseText}>
                        {isPlaying ? '\u2161' : '\u25B6'}
                      </Text>
                    </Pressable>
                    <Text style={styles.playbackTime}>{formatRoundClock(currentTime)}</Text>
                    <View
                      accessibilityActions={[
                        { name: 'increment', label: 'Seek forward 10 seconds' },
                        { name: 'decrement', label: 'Seek backward 10 seconds' },
                      ]}
                      accessibilityLabel="Video progress"
                      accessibilityRole="adjustable"
                      accessibilityValue={{
                        max: Math.round(duration),
                        min: 0,
                        now: Math.round(currentTime),
                        text: `${formatRoundClock(currentTime)} of ${formatRoundClock(duration)}`,
                      }}
                      onAccessibilityAction={({ nativeEvent }) => {
                        if (nativeEvent.actionName === 'increment') seekTo(currentTime + 10);
                        if (nativeEvent.actionName === 'decrement') seekTo(currentTime - 10);
                      }}
                      onLayout={(layoutEvent) => {
                        setProgressWidth(layoutEvent.nativeEvent.layout.width);
                      }}
                      onMoveShouldSetResponder={() => true}
                      onResponderGrant={startScrubbing}
                      onResponderMove={moveScrubbing}
                      onResponderRelease={finishScrubbing}
                      onResponderTerminate={finishScrubbing}
                      onStartShouldSetResponder={() => true}
                      style={styles.progressHitArea}
                    >
                      <View style={styles.progressTrack}>
                        <View
                          style={[styles.progressFill, { width: `${playbackProgress * 100}%` }]}
                        />
                        <View
                          style={[styles.progressThumb, { left: `${playbackProgress * 100}%` }]}
                        />
                      </View>
                    </View>
                    <Text style={styles.playbackTime}>{formatRoundClock(duration)}</Text>
                  </View>
                )}
              </View>
            </View>
            <ConfirmationPrompt
              cancelLabel={null}
              confirmLabel="OK"
              embedded
              message={saveNotice?.message ?? ''}
              onCancel={() => setSaveNotice(null)}
              onConfirm={() => setSaveNotice(null)}
              title={saveNotice?.title ?? ''}
              visible={saveNotice !== null}
            />
          </View>
        </PlaybackViewport>
      </Modal>
    </>
  );
}

function PlaybackViewport({ portrait, children }: PropsWithChildren<{ portrait: boolean }>) {
  return portrait ? <View style={styles.modalRoot}>{children}</View>
    : <LandscapeViewport>{children}</LandscapeViewport>;
}

function setPlayerMuted(player: VideoPlayer, muted: boolean) {
  player.muted = muted;
}

function seekVideoPlayer(player: VideoPlayer, time: number) {
  player.currentTime = time;
}

function setPlayerSeekTolerance(player: VideoPlayer, tolerance: number) {
  player.seekTolerance = { toleranceAfter: tolerance, toleranceBefore: tolerance };
}

function setPlayerScrubbingMode(player: VideoPlayer, enabled: boolean) {
  player.scrubbingModeOptions = { scrubbingModeEnabled: enabled };
}

function getScrubAxisPosition(event: GestureResponderEvent, portrait: boolean) {
  return Platform.OS === 'web' || portrait ? event.nativeEvent.pageX : event.nativeEvent.pageY;
}

function clampTime(time: number, duration: number) {
  return Math.max(0, Math.min(duration, time));
}

function pauseAudioPlayer(player: AudioPlayer) {
  try {
    player.pause();
  } catch {
    // The hook may have already released its native player while the view unmounts.
  }
}

function enablePlayerAudio(player: VideoPlayer) {
  setPlaybackAudioMode()
    .catch(() => undefined)
    .finally(() => {
      player.volume = 1;
      player.audioMixingMode = 'doNotMix';
      player.muted = false;
      player.play();
    });
}

function setPlaybackAudioMode() {
  return setAudioModeAsync({
    allowsRecording: false,
    interruptionMode: 'doNotMix',
    playsInSilentMode: true,
    shouldRouteThroughEarpiece: false,
  });
}

function restoreAppAudioMode() {
  setAudioModeAsync({
    allowsRecording: false,
    interruptionMode: 'mixWithOthers',
    playsInSilentMode: false,
    shouldRouteThroughEarpiece: false,
  }).catch(() => undefined);
}

function getEventAtTime(events: RoundVideoEvent[], timeMs: number) {
  let current: RoundVideoEvent | undefined;
  for (const event of events) {
    if (event.atMs > timeMs) break;
    current = event;
  }
  return current;
}

function getContainedVideoFrame(
  container: { width: number; height: number },
  video: { width: number; height: number },
) {
  if (
    container.width <= 0 ||
    container.height <= 0 ||
    video.width <= 0 ||
    video.height <= 0
  ) {
    return { x: 0, y: 0, width: container.width, height: container.height };
  }

  const containerAspect = container.width / container.height;
  const videoAspect = video.width / video.height;

  if (videoAspect > containerAspect) {
    const height = container.width / videoAspect;
    return {
      x: 0,
      y: (container.height - height) / 2,
      width: container.width,
      height,
    };
  }

  const width = container.height * videoAspect;
  return {
    x: (container.width - width) / 2,
    y: 0,
    width,
    height: container.height,
  };
}

function PlaybackOverlay({
  currentTimeMs,
  event,
  compact = false,
}: {
  currentTimeMs: number;
  event?: RoundVideoEvent;
  compact?: boolean;
}) {
  if (!event) return null;
  const palette = getEventPalette(event.kind);
  const text = event.text.replace(/\s+/g, ' ').trim();
  const byline = event.byline?.replace(/\s+/g, ' ').trim();
  const timerText = getOverlayTimerText(event, currentTimeMs);
  return (
    <View pointerEvents="none" style={[styles.overlay, compact && styles.overlayCompact]}>
      <View
        style={[
          styles.overlayCard,
          compact && styles.overlayCardCompact,
          { backgroundColor: palette.background },
        ]}
      >
        <Text
          adjustsFontSizeToFit
          allowFontScaling={false}
          ellipsizeMode="clip"
          minimumFontScale={0.01}
          numberOfLines={1}
          style={[
            styles.overlayText,
            compact && styles.overlayTextCompact,
            { color: palette.foreground },
          ]}
        >
          {text}
        </Text>
        {byline && (
          <Text
            adjustsFontSizeToFit
            allowFontScaling={false}
            ellipsizeMode="clip"
            minimumFontScale={0.01}
            numberOfLines={1}
            style={[
              styles.overlayByline,
              compact && styles.overlayBylineCompact,
              { color: palette.foreground },
            ]}
          >
            by {byline}
          </Text>
        )}
        {timerText && (
          <Text
            allowFontScaling={false}
            style={[
              styles.overlayTimer,
              compact && styles.overlayTimerCompact,
              { color: palette.foreground },
            ]}
          >
            {timerText}
          </Text>
        )}
      </View>
    </View>
  );
}

function getOverlayTimerText(event: RoundVideoEvent, currentTimeMs: number) {
  if (
    event.timerEndsAtMs === undefined ||
    (event.kind !== 'card' && event.kind !== 'correct' && event.kind !== 'passed')
  ) {
    return null;
  }
  return formatRoundClock(Math.max(0, Math.ceil((event.timerEndsAtMs - currentTimeMs) / 1000)));
}

function getEventPalette(kind: RoundVideoEvent['kind']) {
  switch (kind) {
    case 'correct':
      return { background: 'rgba(135, 237, 170, 0.64)', foreground: colors.ink };
    case 'passed':
      return { background: 'rgba(255, 119, 43, 0.64)', foreground: colors.passText };
    case 'times-up':
    case 'countdown':
      return { background: 'rgba(50, 139, 232, 0.64)', foreground: colors.white };
    case 'card':
      return { background: 'rgba(247, 245, 239, 0.64)', foreground: colors.play };
  }
}

const styles = StyleSheet.create({
  frame: { overflow: 'hidden', backgroundColor: '#111111' },
  portraitFrame: { aspectRatio: 9 / 16, backgroundColor: '#D1D5DB' },
  portraitThumbnailCapture: { height: '100%', aspectRatio: 9 / 16, alignSelf: 'center' },
  thumbnailPlayBadge: {
    position: 'absolute',
    top: '50%',
    left: '50%',
    width: 38,
    height: 38,
    marginTop: -19,
    marginLeft: -19,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 19,
    backgroundColor: 'rgba(0, 0, 0, 0.62)',
  },
  thumbnailPlayIcon: { marginLeft: 2, color: '#FFFFFF', fontSize: 17 },
  modalRoot: { flex: 1, backgroundColor: '#000000' },
  expandedFrame: { flex: 1, backgroundColor: '#000000' },
  videoChrome: { position: 'absolute', overflow: 'hidden' },
  overlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 52,
    alignItems: 'center',
  },
  overlayCard: {
    minWidth: '30%',
    maxWidth: '100%',
    minHeight: 48,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: 12,
  },
  overlayCompact: {
    bottom: 5,
  },
  overlayCardCompact: {
    minHeight: 22,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 6,
  },
  overlayText: {
    flexShrink: 1,
    fontSize: 22,
    lineHeight: 25,
    fontFamily: 'Inter_900Black',
    fontWeight: '900',
    textAlign: 'center',
  },
  overlayTextCompact: { fontSize: 10, lineHeight: 11 },
  overlayByline: {
    marginTop: 2,
    flexShrink: 1,
    fontSize: 14,
    lineHeight: 17,
    fontFamily: 'Inter_600SemiBold',
    fontWeight: '600',
    textAlign: 'center',
    opacity: 0.72,
  },
  overlayBylineCompact: { marginTop: 1, fontSize: 6, lineHeight: 7 },
  overlayTimer: { marginTop: 2, fontSize: 12, lineHeight: 14, fontFamily: 'Inter_800ExtraBold', fontWeight: '800', textAlign: 'center' },
  overlayTimerCompact: { marginTop: 1, fontSize: 5, lineHeight: 6 },
  closeButtonPosition: {
    position: 'absolute',
  },
  playerActions: {
    position: 'absolute',
    flexDirection: 'row',
    gap: spacing.sm,
    zIndex: 20,
    elevation: 20,
  },
  playerActionButton: {
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(0, 0, 0, 0.68)',
  },
  downloadButton: { backgroundColor: 'rgba(56, 109, 236, 0.94)' },
  downloadButtonText: {
    color: colors.white,
    fontSize: 10,
    fontFamily: 'Inter_900Black',
    fontWeight: '900',
    letterSpacing: 0.8,
  },
  playbackControls: {
    position: 'absolute',
    bottom: 8,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
    zIndex: 20,
    elevation: 20,
  },
  playPauseButton: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 20,
  },
  playPauseText: { color: colors.white, fontSize: 18, fontFamily: 'Inter_900Black', fontWeight: '900' },
  playbackTime: {
    minWidth: 38,
    color: colors.white,
    fontSize: 11,
    fontFamily: 'Inter_800ExtraBold',
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
    textAlign: 'center',
  },
  progressHitArea: { flex: 1, height: 40, justifyContent: 'center' },
  progressTrack: {
    height: 6,
    borderRadius: 3,
    backgroundColor: 'rgba(255, 255, 255, 0.36)',
  },
  progressFill: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    borderRadius: 3,
    backgroundColor: colors.play,
  },
  progressThumb: {
    position: 'absolute',
    top: -4,
    width: 14,
    height: 14,
    marginLeft: -7,
    borderRadius: 7,
    backgroundColor: colors.white,
  },
  pressed: { opacity: 0.7, transform: [{ scale: 0.96 }] },
  disabled: { opacity: 0.55 },
});
