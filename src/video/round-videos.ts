import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

import type { RoundResultSnapshot } from '@/game/round-result-snapshot';
import { loadRoundHistory } from '@/storage/round-history';
import type { SavedRound } from '@/storage/round-history';
import { logVideoDiagnostic, warnVideoDiagnostic } from '@/video/video-diagnostics';
import type { RecordingCompleteness } from '@/video/recording-completeness';

const STORAGE_KEY = 'whatz-it:round-videos:v1';
const MAX_STORED_VIDEOS = 10;
const VIDEO_DIRECTORY_NAME = 'round-videos';
const COMPLETED_EXPORT_PATTERN = /^(\d+-[a-z0-9]+)-export\.mp4$/i;

export type RoundVideo = {
  id: string;
  roundId?: string;
  uri: string;
  audioUri?: string;
  exportUri?: string;
  thumbnailUri?: string;
  playbackIncludesOverlays?: boolean;
  exportIncludesOverlays?: boolean;
  requiresBrandedExport?: boolean;
  exportStatus?: 'preparing' | 'ready' | 'failed';
  deckId: string;
  createdAt: number;
  events?: RoundVideoEvent[];
  resultSnapshot?: RoundResultSnapshot;
  recordingCompleteness?: RecordingCompleteness;
};

export type RoundVideoEvent = {
  atMs: number;
  kind: 'countdown' | 'card' | 'correct' | 'passed' | 'times-up';
  text: string;
  byline?: string;
  timerEndsAtMs?: number;
};

type StoredRoundVideo = Omit<RoundVideo, 'uri' | 'audioUri' | 'exportUri' | 'thumbnailUri'> & {
  uri: string;
  audioUri?: string;
  exportUri?: string;
  thumbnailUri?: string;
};

function readExtension(uri: string) {
  const match = uri.split('?')[0].match(/\.([a-zA-Z0-9]+)$/);
  return match?.[1] ?? 'mp4';
}

async function readStoredMetadata(): Promise<StoredRoundVideo[]> {
  const stored = await AsyncStorage.getItem(STORAGE_KEY);
  if (!stored) return [];
  try {
    const parsed = JSON.parse(stored) as StoredRoundVideo[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export const readRoundVideoMetadata = readStoredMetadata;
let retainedRounds: SavedRound[] | null = null;

function belongsToRetainedRound(video: RoundVideo) {
  return retainedRounds === null || retainedRounds.some((round) =>
    round.id === (video.roundId ?? video.id) || round.videoId === video.id);
}

type RoundVideoLibraryListener = (videos: RoundVideo[]) => void;

const roundVideoLibraryListeners = new Set<RoundVideoLibraryListener>();

export function subscribeToRoundVideoLibrary(listener: RoundVideoLibraryListener) {
  roundVideoLibraryListeners.add(listener);
  return () => roundVideoLibraryListeners.delete(listener);
}

function notifyRoundVideoLibrary(videos: RoundVideo[]) {
  roundVideoLibraryListeners.forEach((listener) => {
    try {
      listener(videos);
    } catch {
      // A screen listener must never interrupt video persistence.
    }
  });
}

async function writeStoredMetadata(videos: RoundVideo[], notifyListeners = true) {
  const retained = videos.filter(belongsToRetainedRound);
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(retained.map(toStoredRoundVideo)));
  if (notifyListeners) notifyRoundVideoLibrary(retained);
}

export async function pruneRoundVideos(rounds: SavedRound[]) {
  retainedRounds = rounds;
  if (Platform.OS === 'web') return;
  const { File, videos } = await readHydratedMetadata();
  const next = videos.filter(belongsToRetainedRound);
  videos.filter((video) => !belongsToRetainedRound(video)).forEach((video) => deleteVideoFiles(video, File));
  if (next.length !== videos.length) await writeStoredMetadata(next);
}

const activeExports = new Map<string, Promise<RoundVideo>>();
const activeThumbnailStores = new Map<string, Promise<RoundVideo | null>>();
let thumbnailStoreQueue: Promise<void> = Promise.resolve();
const pendingManagedVideoIds = new Set<string>();
let storageMaintenancePromise: Promise<void> | null = null;

export function initializeRoundVideoStorage() {
  if (Platform.OS === 'web') return Promise.resolve();
  storageMaintenancePromise ??= (async () => {
    try {
      const { performVideoStorageMaintenance } = await import('whatz-it-video-export');
      const result = await performVideoStorageMaintenance();
      if (result) logVideoDiagnostic('startup storage maintenance completed', result);
    } catch (error) {
      warnVideoDiagnostic('startup storage maintenance failed', error);
    }
  })();
  return storageMaintenancePromise;
}

export async function loadRoundVideos() {
  if (Platform.OS === 'web') return [];
  // Migrate scores and enforce the shared round limit before loading media.
  await loadRoundHistory(await readStoredMetadata());
  const { File, storedVideos, videoDirectory, videos } = await readHydratedMetadata();
  const available = videos.flatMap((video) => {
    const sourceExists = new File(video.uri).exists;
    const audioUri = video.audioUri && new File(video.audioUri).exists ? video.audioUri : undefined;
    let exportUri = video.exportUri && new File(video.exportUri).exists ? video.exportUri : undefined;
    const thumbnailUri =
      video.thumbnailUri && new File(video.thumbnailUri).exists ? video.thumbnailUri : undefined;
    const hasLegacyIosOverlayExport =
      Platform.OS === 'ios' &&
      !!exportUri &&
      !!video.events?.length &&
      video.exportIncludesOverlays === undefined;
    if (hasLegacyIosOverlayExport && exportUri) {
      new File(exportUri).delete();
      exportUri = undefined;
    }
    if (!sourceExists && !exportUri) return [];
    const requiresExport = video.requiresBrandedExport || !!video.events?.length;
    return [
      {
        ...video,
        uri: sourceExists ? video.uri : exportUri!,
        audioUri,
        exportUri,
        thumbnailUri,
        exportIncludesOverlays: exportUri ? video.exportIncludesOverlays : undefined,
        exportStatus: exportUri
          ? ('ready' as const)
          : requiresExport
            ? video.exportStatus === 'failed'
              ? ('failed' as const)
              : ('preparing' as const)
            : ('ready' as const),
      },
    ];
  });
  const uniqueAvailable = deduplicateRoundVideosById(available);
  const recovered = recoverCompletedExports(videoDirectory, uniqueAvailable, File);
  await loadRoundHistory(recovered);
  const next = recovered
    .filter(belongsToRetainedRound)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_STORED_VIDEOS)
    .map(compactCompletedExport);
  if (JSON.stringify(next.map(toStoredRoundVideo)) !== JSON.stringify(storedVideos)) {
    await writeStoredMetadata(next);
  }
  reconcileRoundVideoDirectory(videoDirectory, next, File);
  return next;
}

export async function storeRoundVideo(
  temporaryUri: string,
  temporaryAudioUri: string | undefined,
  deckId: string,
  events: RoundVideoEvent[] = [],
  diagnosticId?: string,
  temporaryReadyExportUri?: string,
  playbackIncludesOverlays = false,
  requiresBrandedExport = false,
  resultSnapshot?: RoundResultSnapshot,
  roundId?: string,
  recordingCompleteness: RecordingCompleteness = 'complete',
) {
  const persistenceStartedAt = Date.now();
  if (Platform.OS === 'web') throw new Error('Round recording is only available on a device.');
  const fileSystemImportStartedAt = Date.now();
  const { Directory, File, Paths } = await import('expo-file-system');
  logVideoDiagnostic('round video file system loaded for persistence', {
    diagnosticId,
    elapsedMs: Date.now() - fileSystemImportStartedAt,
  });
  const videoDirectory = new Directory(Paths.document, VIDEO_DIRECTORY_NAME);
  videoDirectory.create({ idempotent: true, intermediates: true });
  const createdAt = Date.now();
  const id = `${createdAt}-${Math.random().toString(36).slice(2, 8)}`;
  const destination = new File(videoDirectory, `${id}.${readExtension(temporaryUri)}`);
  const sourceVideo = new File(temporaryUri);
  const readyExportIsSourceVideo = temporaryReadyExportUri === temporaryUri;
  const sourceVideoSize = sourceVideo.size;
  const videoMoveStartedAt = Date.now();
  await sourceVideo.move(destination);
  logVideoDiagnostic('round source video moved to persistent storage', {
    diagnosticId,
    elapsedMs: Date.now() - videoMoveStartedAt,
    sourceSize: sourceVideoSize,
    destinationSize: destination.size,
  });

  let audioUri: string | undefined;
  if (temporaryAudioUri) {
    const audioDestination = new File(
      videoDirectory,
      `${id}-audio.${readExtension(temporaryAudioUri)}`,
    );
    const sourceAudio = new File(temporaryAudioUri);
    const sourceAudioSize = sourceAudio.size;
    const audioMoveStartedAt = Date.now();
    await sourceAudio.move(audioDestination);
    logVideoDiagnostic('round audio moved to persistent storage', {
      diagnosticId,
      elapsedMs: Date.now() - audioMoveStartedAt,
      sourceSize: sourceAudioSize,
      destinationSize: audioDestination.size,
    });
    audioUri = audioDestination.uri;
  }

  let exportUri: string | undefined;
  if (readyExportIsSourceVideo) {
    // A stitched live-overlay recording already contains both video and audio,
    // so the persisted source is also the immediately downloadable file.
    exportUri = destination.uri;
  } else if (temporaryReadyExportUri) {
    const exportDestination = new File(videoDirectory, `${id}-export.mp4`);
    const sourceExport = new File(temporaryReadyExportUri);
    const sourceExportSize = sourceExport.size;
    const exportMoveStartedAt = Date.now();
    await sourceExport.move(exportDestination);
    exportUri = exportDestination.uri;
    logVideoDiagnostic('live overlay export moved to persistent storage', {
      diagnosticId,
      elapsedMs: Date.now() - exportMoveStartedAt,
      sourceSize: sourceExportSize,
      destinationSize: exportDestination.size,
    });
  }

  logVideoDiagnostic('round files persisted', {
    audioDestinationExists: audioUri ? new File(audioUri).exists : false,
    audioDestinationSize: audioUri ? new File(audioUri).size : 0,
    audioUri,
    diagnosticId,
    exportDestinationExists: exportUri ? new File(exportUri).exists : false,
    exportDestinationSize: exportUri ? new File(exportUri).size : 0,
    exportUri,
    sourceAudioExistsAfterMove: temporaryAudioUri ? new File(temporaryAudioUri).exists : false,
    sourceAudioUri: temporaryAudioUri,
    videoDestinationExists: destination.exists,
    videoDestinationSize: destination.size,
    sourceVideoExistsAfterMove: new File(temporaryUri).exists,
    videoUri: destination.uri,
    totalElapsedMs: Date.now() - persistenceStartedAt,
  });

  const video: RoundVideo = {
    id,
    roundId,
    uri: destination.uri,
    audioUri,
    exportUri,
    playbackIncludesOverlays,
    exportIncludesOverlays: exportUri ? true : undefined,
    requiresBrandedExport,
    exportStatus: exportUri || (!requiresBrandedExport && !events.length) ? 'ready' : 'preparing',
    deckId,
    createdAt,
    events,
    resultSnapshot,
    recordingCompleteness,
  };
  const storedVideo = compactCompletedExport(video);
  const libraryLoadStartedAt = Date.now();
  pendingManagedVideoIds.add(id);
  let previous: RoundVideo[];
  try {
    previous = await loadRoundVideos();
  } finally {
    pendingManagedVideoIds.delete(id);
  }
  logVideoDiagnostic('round video library loaded during persistence', {
    diagnosticId,
    elapsedMs: Date.now() - libraryLoadStartedAt,
    previousVideoCount: previous.length,
  });
  await loadRoundHistory([storedVideo, ...previous]);
  if (!belongsToRetainedRound(storedVideo)) {
    deleteVideoFiles(storedVideo, File);
    throw new Error('This round is no longer in the ten most recent rounds.');
  }
  const next = [storedVideo, ...previous].filter(belongsToRetainedRound).slice(0, MAX_STORED_VIDEOS);
  const removed = previous.filter((item) => !next.some((kept) => kept.id === item.id));
  removed.forEach((item) => deleteVideoFiles(item, File));
  const metadataWriteStartedAt = Date.now();
  await writeStoredMetadata(next);
  logVideoDiagnostic('round video metadata persisted', {
    diagnosticId,
    elapsedMs: Date.now() - metadataWriteStartedAt,
    totalElapsedMs: Date.now() - persistenceStartedAt,
    videoCount: next.length,
    videoId: storedVideo.id,
  });
  deleteSupersededVideoFiles(video, storedVideo, File);
  return storedVideo;
}

export async function deleteRoundVideo(id: string) {
  if (Platform.OS === 'web') return [];
  const { File, videos } = await readHydratedMetadata();
  const removed = videos.find((video) => video.id === id);
  if (removed) deleteVideoFiles(removed, File);
  const next = videos.filter((video) => video.id !== id);
  await writeStoredMetadata(next);
  return next;
}

export async function storeRoundVideoThumbnail(id: string, temporaryUri: string) {
  if (Platform.OS === 'web') return null;
  const activeStore = activeThumbnailStores.get(id);
  if (activeStore) {
    const { File } = await import('expo-file-system');
    const redundantThumbnail = new File(temporaryUri);
    if (redundantThumbnail.exists) redundantThumbnail.delete();
    return activeStore;
  }

  const storing = thumbnailStoreQueue
    .then(() => storeRoundVideoThumbnailOnce(id, temporaryUri))
    .finally(() => {
      activeThumbnailStores.delete(id);
    });
  thumbnailStoreQueue = storing.then(
    () => undefined,
    () => undefined,
  );
  activeThumbnailStores.set(id, storing);
  return storing;
}

async function storeRoundVideoThumbnailOnce(id: string, temporaryUri: string) {
  const { Directory, File, Paths } = await import('expo-file-system');
  const videoDirectory = new Directory(Paths.document, VIDEO_DIRECTORY_NAME);
  videoDirectory.create({ idempotent: true, intermediates: true });
  const temporaryThumbnail = new File(temporaryUri);
  const destination = new File(videoDirectory, `${id}-thumbnail.jpg`);

  if (destination.exists) destination.delete();
  await temporaryThumbnail.move(destination);

  const { videos } = await readHydratedMetadata();
  const current = videos.find((video) => video.id === id);
  if (!current) {
    if (destination.exists) destination.delete();
    return null;
  }

  const thumbnailVideo = { ...current, thumbnailUri: destination.uri };
  const next = videos.map((video) => (video.id === id ? thumbnailVideo : video));
  // Thumbnail persistence is background maintenance. Avoid re-rendering the
  // library after every item in a legacy migration batch; the generated native
  // image is already visible and the durable URI will be picked up next load.
  await writeStoredMetadata(next, false);
  logVideoDiagnostic('round thumbnail persisted', { videoId: id });
  return thumbnailVideo;
}

export function isRoundVideoReadyToSave(video: RoundVideo) {
  return video.requiresBrandedExport || video.events?.length
    ? video.exportStatus === 'ready' && !!video.exportUri
    : true;
}

export type LiveOverlayExportSegment = {
  videoUri: string;
  audioUri: string | null;
  microphoneOffsetMs: number;
};

export function prepareLiveOverlayVideoExport(
  video: RoundVideo,
  segments: LiveOverlayExportSegment[],
) {
  const existing = activeExports.get(video.id);
  if (existing) return existing;
  const preparing = prepareLiveOverlayVideoExportOnce(video, segments).finally(() => {
    activeExports.delete(video.id);
  });
  activeExports.set(video.id, preparing);
  return preparing;
}

export function prepareRoundVideoExport(video: RoundVideo) {
  const existing = activeExports.get(video.id);
  if (existing) return existing;
  const preparing = prepareRoundVideoExportOnce(video).finally(() => {
    activeExports.delete(video.id);
  });
  activeExports.set(video.id, preparing);
  return preparing;
}

export async function prepareRoundVideoExports(videos: RoundVideo[]) {
  const prepared: RoundVideo[] = [];
  for (const video of videos) {
    prepared.push(isRoundVideoReadyToSave(video) ? video : await prepareRoundVideoExport(video));
  }
  return prepared;
}

export async function saveRoundVideoToDevice(video: RoundVideo) {
  if (Platform.OS === 'web') throw new Error('Saving videos is only available on a device.');
  const { Asset, requestPermissionsAsync } = await import('expo-media-library');
  // Android 11+ can add an app-owned video to MediaStore without storage access.
  // Older Android versions and iOS still need write-only permission.
  if (Platform.OS !== 'android' || Number(Platform.Version) < 30) {
    const permission = await requestPermissionsAsync(true, ['video']);
    if (!permission.granted) throw new Error('Media library permission was not granted.');
  }
  const saveUri = video.requiresBrandedExport || video.events?.length ? video.exportUri : video.uri;
  if (!saveUri) throw new Error('This video is still being prepared.');
  const { File } = await import('expo-file-system');
  const saveFile = new File(saveUri);
  const nativeAudioValidated = await usesReliableNativeAudioValidation();
  const saveAudioTrackCount = nativeAudioValidated
    ? null
    : await inspectVideoAudioTrackCount(saveUri);
  logVideoDiagnostic('media library save started', {
    audioUri: video.audioUri,
    exportIncludesOverlays: video.exportIncludesOverlays,
    exportUri: video.exportUri,
    saveFileExists: saveFile.exists,
    saveFileSize: saveFile.size,
    saveAudioTrackCount,
    nativeAudioValidated,
    saveUri,
    sourceVideoUri: video.uri,
  });
  if (video.audioUri && saveAudioTrackCount === 0 && !nativeAudioValidated) {
    throw new Error(
      'The exported video has no audio track, so it was not saved. Please send the [RoundVideo] terminal logs so this can be diagnosed.',
    );
  }
  if (video.audioUri && saveAudioTrackCount === 0 && nativeAudioValidated) {
    warnVideoDiagnostic(
      'Expo Video reported no audio tracks after native validation succeeded',
      'Continuing because exporter version 3 validated the finished MP4 with AVFoundation.',
      { saveUri },
    );
  }
  await Asset.create(saveUri);
  logVideoDiagnostic('media library save completed', { saveUri });
}

async function prepareLiveOverlayVideoExportOnce(
  video: RoundVideo,
  segments: LiveOverlayExportSegment[],
): Promise<RoundVideo> {
  const exportStartedAt = Date.now();
  const { Directory, File, Paths } = await import('expo-file-system');
  if (segments.length === 0) {
    return updateStoredVideo({
      ...video,
      exportUri: undefined,
      exportIncludesOverlays: undefined,
      exportStatus: 'failed',
    });
  }
  await updateStoredVideo({
    ...video,
    exportUri: undefined,
    exportIncludesOverlays: undefined,
    exportStatus: 'preparing',
  });
  let temporaryExportUri: string | undefined;
  const temporarySegmentUris: string[] = [];
  try {
    const { muxLiveOverlayVideo, stitchRoundVideoSegments, supportsLiveOverlayMux } =
      await import('whatz-it-video-export');
    logVideoDiagnostic('live branded export preparing', {
      hasAudio: segments.some((segment) => !!segment.audioUri),
      segmentCount: segments.length,
      videoId: video.id,
    });
    if (segments.length === 1) {
      const [segment] = segments;
      if (segment.audioUri) {
        if (!supportsLiveOverlayMux()) {
          throw new Error('The installed native exporter does not support live-overlay muxing.');
        }
        temporaryExportUri = await muxLiveOverlayVideo(
          segment.videoUri,
          segment.audioUri,
          segment.microphoneOffsetMs,
        );
      } else {
        temporaryExportUri = segment.videoUri;
      }
    } else {
      if (segments.some((segment) => !!segment.audioUri) && !supportsLiveOverlayMux()) {
        throw new Error('The installed native exporter does not support live-overlay muxing.');
      }
      const muxedSegments = await Promise.all(
        segments.map(async (segment) => {
          if (!segment.audioUri) return segment.videoUri;
          const uri = await muxLiveOverlayVideo(
            segment.videoUri,
            segment.audioUri,
            segment.microphoneOffsetMs,
          );
          temporarySegmentUris.push(uri);
          return uri;
        }),
      );
      temporaryExportUri = await stitchRoundVideoSegments(
        muxedSegments.map((videoUri) => ({
          videoUri,
          audioUri: null,
        })),
      );
    }

    const videoDirectory = new Directory(Paths.document, VIDEO_DIRECTORY_NAME);
    videoDirectory.create({ idempotent: true, intermediates: true });
    const destination = new File(videoDirectory, `${video.id}-export.mp4`);
    if (destination.exists) destination.delete();
    const temporaryExport = new File(temporaryExportUri);
    await temporaryExport.move(destination);
    logVideoDiagnostic('live branded export ready', {
      destinationSize: destination.size,
      destinationUri: destination.uri,
      elapsedMs: Date.now() - exportStartedAt,
      segmentCount: segments.length,
      videoId: video.id,
    });
    return persistCompletedExport(video, destination.uri, true);
  } catch (error) {
    warnVideoDiagnostic('live branded export failed', error, {
      elapsedMs: Date.now() - exportStartedAt,
      segmentCount: segments.length,
      temporaryExportUri,
      videoId: video.id,
    });
    return updateStoredVideo({
      ...video,
      exportUri: undefined,
      exportIncludesOverlays: undefined,
      exportStatus: 'failed',
    });
  } finally {
    if (temporaryExportUri) {
      const temporaryFile = new File(temporaryExportUri);
      if (temporaryFile.exists) temporaryFile.delete();
    }
    temporarySegmentUris.forEach((uri) => {
      const temporaryFile = new File(uri);
      if (temporaryFile.exists) temporaryFile.delete();
    });
  }
}

async function prepareRoundVideoExportOnce(video: RoundVideo): Promise<RoundVideo> {
  const exportStartedAt = Date.now();
  if (Platform.OS === 'web' || (!video.requiresBrandedExport && !video.events?.length)) {
    return updateStoredVideo({ ...video, exportStatus: 'ready' });
  }
  const events = video.events ?? [];
  const { Directory, File, Paths } = await import('expo-file-system');
  if (video.exportUri && new File(video.exportUri).exists) {
    return updateStoredVideo({ ...video, exportStatus: 'ready' });
  }

  const preparingMetadataStartedAt = Date.now();
  await updateStoredVideo({
    ...video,
    exportUri: undefined,
    exportIncludesOverlays: undefined,
    exportStatus: 'preparing',
  });
  logVideoDiagnostic('native export preparing state persisted', {
    elapsedMs: Date.now() - preparingMetadataStartedAt,
    videoId: video.id,
  });
  let temporaryExportUri: string | undefined;
  try {
    const {
      exportOverlayVideo,
      getIosVideoExportVersion,
      supportsFixedIosOverlayExport,
      supportsReliableIosAudioExport,
    } =
      await import('whatz-it-video-export');
    // Existing iOS development builds contain an overlay animation that leaves every
    // prior card visible. Export clean video plus audio until the corrected native
    // exporter arrives in the eventual production build.
    const exportEvents =
      Platform.OS === 'ios' && !supportsFixedIosOverlayExport() ? [] : events;
    const audioFile = video.audioUri ? new File(video.audioUri) : null;
    const sourceVideoFile = new File(video.uri);
    const iosVideoExportVersion = Platform.OS === 'ios' ? getIosVideoExportVersion() : null;
    const nativeAudioValidated = Platform.OS === 'ios' && supportsReliableIosAudioExport();
    logVideoDiagnostic('native export started', {
      audioFileExists: audioFile?.exists ?? false,
      audioFileSize: audioFile?.size ?? 0,
      audioUri: video.audioUri,
      exportEventCount: exportEvents.length,
      iosVideoExportVersion,
      nativeAudioValidated,
      sourceEventCount: events.length,
      sourceVideoExists: sourceVideoFile.exists,
      sourceVideoSize: sourceVideoFile.size,
      sourceVideoUri: video.uri,
      supportsFixedIosOverlays: supportsFixedIosOverlayExport(),
      supportsReliableIosAudio: supportsReliableIosAudioExport(),
    });
    if (
      Platform.OS === 'ios' &&
      video.audioUri &&
      !supportsReliableIosAudioExport()
    ) {
      throw new Error(
        'This installed app build does not contain the reliable audio exporter. Install the updated build, then retry this export.',
      );
    }
    const brandingStartedAt = Date.now();
    const branding = await loadExportBrandingUris();
    logVideoDiagnostic('native export branding resolved', {
      elapsedMs: Date.now() - brandingStartedAt,
      hasHeadshot: !!branding?.headshotUri,
      hasWordmark: !!branding?.wordmarkUri,
      videoId: video.id,
    });
    const nativeExportStartedAt = Date.now();
    temporaryExportUri = await exportOverlayVideo(
      video.uri,
      video.audioUri ?? null,
      exportEvents,
      branding?.headshotUri ?? null,
      branding?.wordmarkUri ?? null,
    );
    logVideoDiagnostic('native overlay export promise resolved', {
      elapsedMs: Date.now() - nativeExportStartedAt,
      temporaryExportUri,
      videoId: video.id,
    });
    const videoDirectory = new Directory(Paths.document, VIDEO_DIRECTORY_NAME);
    videoDirectory.create({ idempotent: true, intermediates: true });
    const destination = new File(videoDirectory, `${video.id}-export.mp4`);
    if (destination.exists) destination.delete();
    const temporaryExport = new File(temporaryExportUri);
    const exportMoveStartedAt = Date.now();
    await temporaryExport.move(destination);
    logVideoDiagnostic('native export moved to persistent storage', {
      destinationSize: destination.size,
      elapsedMs: Date.now() - exportMoveStartedAt,
      videoId: video.id,
    });
    const audioInspectionStartedAt = Date.now();
    const exportedAudioTrackCount = nativeAudioValidated
      ? null
      : await inspectVideoAudioTrackCount(destination.uri);
    logVideoDiagnostic('native export completed', {
      destinationExists: destination.exists,
      destinationSize: destination.size,
      destinationUri: destination.uri,
      exportedAudioTrackCount,
      audioInspectionElapsedMs: Date.now() - audioInspectionStartedAt,
      temporaryExportUri,
      totalElapsedMs: Date.now() - exportStartedAt,
      videoId: video.id,
    });
    if (video.audioUri && exportedAudioTrackCount === 0 && !nativeAudioValidated) {
      if (destination.exists) destination.delete();
      throw new Error('The native exporter returned a video with no audio track.');
    }
    if (video.audioUri && exportedAudioTrackCount === 0 && nativeAudioValidated) {
      warnVideoDiagnostic(
        'Expo Video reported no audio tracks after native export validation succeeded',
        'Accepting the export so its actual embedded audio can be played and saved.',
        { destinationUri: destination.uri },
      );
    }
    return persistCompletedExport(video, destination.uri, exportEvents.length > 0);
  } catch (error) {
    warnVideoDiagnostic('native export failed', error, {
      audioUri: video.audioUri,
      sourceVideoUri: video.uri,
      temporaryExportUri,
      totalElapsedMs: Date.now() - exportStartedAt,
      videoId: video.id,
    });
    return updateStoredVideo({
      ...video,
      exportUri: undefined,
      exportIncludesOverlays: undefined,
      exportStatus: 'failed',
    });
  } finally {
    if (temporaryExportUri) {
      const temporaryFile = new File(temporaryExportUri);
      if (temporaryFile.exists) temporaryFile.delete();
    }
  }
}

let exportBrandingUrisPromise: ReturnType<typeof resolveExportBrandingUris> | null = null;

function loadExportBrandingUris() {
  exportBrandingUrisPromise ??= resolveExportBrandingUris();
  return exportBrandingUrisPromise;
}

async function resolveExportBrandingUris() {
  try {
    const { Asset } = await import('expo-asset');
    const [headshot, wordmark] = await Asset.loadAsync([
      require('../../assets/images/branding/albert-headshot.png'),
      require('../../assets/images/branding/whatz-it-wordmark.png'),
    ]);
    return {
      headshotUri: headshot.localUri ?? headshot.uri,
      wordmarkUri: wordmark.localUri ?? wordmark.uri,
    };
  } catch (error) {
    warnVideoDiagnostic('export branding assets unavailable', error);
    return null;
  }
}

async function usesReliableNativeAudioValidation() {
  if (Platform.OS !== 'ios') return false;
  const { supportsReliableIosAudioExport } = await import('whatz-it-video-export');
  return supportsReliableIosAudioExport();
}

async function inspectVideoAudioTrackCount(uri: string): Promise<number | null> {
  const { createVideoPlayer } = await import('expo-video');
  const player = createVideoPlayer(uri);

  try {
    return await new Promise<number | null>((resolve) => {
      let settled = false;
      const cleanup: (() => void)[] = [];
      const finish = (audioTrackCount: number | null) => {
        if (settled) return;
        settled = true;
        cleanup.forEach((remove) => remove());
        resolve(audioTrackCount);
      };

      const sourceSubscription = player.addListener(
        'sourceLoad',
        ({ availableAudioTracks, duration, videoSource }) => {
          logVideoDiagnostic('video audio tracks inspected', {
            audioTrackCount: availableAudioTracks.length,
            audioTracks: availableAudioTracks,
            duration,
            uri,
            videoSource,
          });
          finish(availableAudioTracks.length);
        },
      );
      cleanup.push(() => sourceSubscription.remove());

      const statusSubscription = player.addListener('statusChange', ({ error, status }) => {
        if (status !== 'error') return;
        warnVideoDiagnostic('video audio track inspection failed', error?.message ?? status, {
          uri,
        });
        finish(null);
      });
      cleanup.push(() => statusSubscription.remove());

      const timeout = setTimeout(() => {
        warnVideoDiagnostic('video audio track inspection timed out', 'Metadata did not load.', {
          status: player.status,
          uri,
        });
        finish(null);
      }, 5000);
      cleanup.push(() => clearTimeout(timeout));
    });
  } finally {
    player.release();
  }
}

async function updateStoredVideo(video: RoundVideo) {
  const { File, videos } = await readHydratedMetadata();
  if (!belongsToRetainedRound(video) || !videos.some((item) => item.id === video.id)) {
    deleteVideoFiles(video, File);
    return video;
  }
  const next = videos.map((item) => (item.id === video.id ? { ...item, ...video } : item));
  await writeStoredMetadata(next);
  return video;
}

async function persistCompletedExport(
  video: RoundVideo,
  exportUri: string,
  exportIncludesOverlays: boolean,
) {
  const completed = compactCompletedExport({
    ...video,
    exportUri,
    exportIncludesOverlays,
    exportStatus: 'ready',
  });
  await updateStoredVideo(completed);
  const { File } = await import('expo-file-system');
  deleteSupersededVideoFiles(video, completed, File);
  return completed;
}

function compactCompletedExport(video: RoundVideo): RoundVideo {
  if (video.exportStatus !== 'ready' || !video.exportUri) return video;
  return {
    ...video,
    uri: video.exportUri,
    audioUri: undefined,
    playbackIncludesOverlays:
      video.exportIncludesOverlays ?? video.playbackIncludesOverlays ?? false,
  };
}

async function readHydratedMetadata() {
  const { Directory, File, Paths } = await import('expo-file-system');
  const videoDirectory = new Directory(Paths.document, VIDEO_DIRECTORY_NAME);
  videoDirectory.create({ idempotent: true, intermediates: true });
  const storedVideos = await readStoredMetadata();
  const videos = storedVideos.map((video) =>
    hydrateStoredRoundVideo(video, videoDirectory, File),
  );
  return { File, storedVideos, videoDirectory, videos };
}

function hydrateStoredRoundVideo(
  video: StoredRoundVideo,
  videoDirectory: import('expo-file-system').Directory,
  FileType: typeof import('expo-file-system').File,
): RoundVideo {
  return {
    ...video,
    uri: resolveManagedFileUri(video.uri, videoDirectory, FileType),
    audioUri: video.audioUri
      ? resolveManagedFileUri(video.audioUri, videoDirectory, FileType)
      : undefined,
    exportUri: video.exportUri
      ? resolveManagedFileUri(video.exportUri, videoDirectory, FileType)
      : undefined,
    thumbnailUri: video.thumbnailUri
      ? resolveManagedFileUri(video.thumbnailUri, videoDirectory, FileType)
      : undefined,
  };
}

function toStoredRoundVideo(video: RoundVideo): StoredRoundVideo {
  return {
    ...video,
    uri: getManagedFileName(video.uri),
    audioUri: video.audioUri ? getManagedFileName(video.audioUri) : undefined,
    exportUri: video.exportUri ? getManagedFileName(video.exportUri) : undefined,
    thumbnailUri: video.thumbnailUri ? getManagedFileName(video.thumbnailUri) : undefined,
  };
}

function resolveManagedFileUri(
  storedUri: string,
  videoDirectory: import('expo-file-system').Directory,
  FileType: typeof import('expo-file-system').File,
) {
  return new FileType(videoDirectory, getManagedFileName(storedUri)).uri;
}

function getManagedFileName(uri: string) {
  const path = uri.split(/[?#]/, 1)[0].replace(/\\/g, '/');
  const fileName = path.slice(path.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(fileName);
  } catch {
    return fileName;
  }
}

function recoverCompletedExports(
  videoDirectory: import('expo-file-system').Directory,
  videos: RoundVideo[],
  FileType: typeof import('expo-file-system').File,
) {
  const completedExports = new Map<string, import('expo-file-system').File>();
  videoDirectory
    .list()
    .filter((entry): entry is import('expo-file-system').File => entry instanceof FileType)
    .forEach((file) => {
      const match = file.name.match(COMPLETED_EXPORT_PATTERN);
      if (match) completedExports.set(match[1].toLowerCase(), file);
    });

  const knownVideoIds = new Set(videos.map((video) => video.id.toLowerCase()));
  const repaired = videos.map((video) => {
    const completedExport = completedExports.get(video.id.toLowerCase());
    const requiresExport = video.requiresBrandedExport || !!video.events?.length;
    if (video.exportUri || !completedExport || !requiresExport) return video;
    logVideoDiagnostic('completed round video export reattached to metadata', {
      exportFile: completedExport.name,
      videoId: video.id,
    });
    return {
      ...video,
      exportUri: completedExport.uri,
      exportIncludesOverlays: true,
      exportStatus: 'ready' as const,
    };
  });

  const recovered = [...completedExports].flatMap(([normalizedRecoveredId, file]) => {
    if (knownVideoIds.has(normalizedRecoveredId)) return [];
    knownVideoIds.add(normalizedRecoveredId);
    const match = file.name.match(COMPLETED_EXPORT_PATTERN)!;
    const recoveredId = match[1];
    if (pendingManagedVideoIds.has(recoveredId) || activeExports.has(recoveredId)) return [];
    const createdAt = Number(recoveredId.split('-', 1)[0]);
    return [
      {
        id: recoveredId,
        uri: file.uri,
        exportUri: file.uri,
        playbackIncludesOverlays: true,
        exportIncludesOverlays: true,
        exportStatus: 'ready' as const,
        deckId: 'recovered',
        createdAt: Number.isFinite(createdAt) ? createdAt : file.creationTime ?? Date.now(),
      },
    ];
  });
  if (recovered.length > 0) {
    logVideoDiagnostic('completed round videos recovered from device storage', {
      recoveredCount: recovered.length,
      recoveredFiles: recovered.map((video) => getManagedFileName(video.uri)),
    });
  }
  return [...repaired, ...recovered];
}

function deduplicateRoundVideosById(videos: RoundVideo[]) {
  const videosById = new Map<string, RoundVideo>();
  const duplicateVideoIds: string[] = [];
  for (const video of videos) {
    const normalizedId = video.id.toLowerCase();
    const existing = videosById.get(normalizedId);
    if (!existing) {
      videosById.set(normalizedId, video);
      continue;
    }
    duplicateVideoIds.push(video.id);
    if (existing.deckId === 'recovered' && video.deckId !== 'recovered') {
      videosById.set(normalizedId, video);
    }
  }
  if (duplicateVideoIds.length > 0) {
    logVideoDiagnostic('duplicate round video metadata repaired', {
      duplicateCount: duplicateVideoIds.length,
      duplicateVideoIds,
    });
  }
  return [...videosById.values()];
}

function deleteVideoFiles(
  video: RoundVideo,
  FileType: typeof import('expo-file-system').File,
) {
  [video.uri, video.audioUri, video.exportUri, video.thumbnailUri].forEach((uri) => {
    if (!uri) return;
    const file = new FileType(uri);
    if (file.exists) file.delete();
  });
}

function deleteSupersededVideoFiles(
  previous: RoundVideo,
  next: RoundVideo,
  FileType: typeof import('expo-file-system').File,
) {
  const retainedUris = new Set(
    [next.uri, next.audioUri, next.exportUri, next.thumbnailUri].filter(Boolean),
  );
  [previous.uri, previous.audioUri, previous.exportUri, previous.thumbnailUri].forEach((uri) => {
    if (!uri || retainedUris.has(uri)) return;
    try {
      const file = new FileType(uri);
      if (file.exists) file.delete();
    } catch (error) {
      warnVideoDiagnostic('superseded round video file cleanup failed', error, { uri });
    }
  });
}

function reconcileRoundVideoDirectory(
  videoDirectory: import('expo-file-system').Directory,
  videos: RoundVideo[],
  FileType: typeof import('expo-file-system').File,
) {
  const referencedFileNames = new Set(
    videos.flatMap((video) => [
      video.uri,
      video.audioUri,
      video.exportUri,
      video.thumbnailUri,
    ])
      .filter((uri): uri is string => !!uri)
      .map(getManagedFileName),
  );
  const activeVideoIds = [
    ...activeExports.keys(),
    ...activeThumbnailStores.keys(),
    ...pendingManagedVideoIds,
  ]
    .map((id) => id.toLowerCase());
  let deletedBytes = 0;
  const deletedFiles: string[] = [];

  videoDirectory.list().forEach((entry) => {
    if (!(entry instanceof FileType) || referencedFileNames.has(entry.name)) return;
    const normalizedName = entry.name.toLowerCase();
    if (activeVideoIds.some((id) => normalizedName.startsWith(id))) return;
    try {
      const entrySize = entry.size;
      entry.delete();
      deletedBytes += entrySize;
      deletedFiles.push(entry.name);
    } catch (error) {
      warnVideoDiagnostic('unreferenced round video file cleanup failed', error, {
        fileName: entry.name,
      });
    }
  });

  if (deletedFiles.length > 0) {
    logVideoDiagnostic('unreferenced round video files deleted', {
      deletedBytes,
      deletedCount: deletedFiles.length,
      deletedFiles,
    });
  }
}
