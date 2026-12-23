import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSafeYouTubeWatchUrl,
  buildYouTubeThumbnail,
  extractYouTubeVideoId,
  formatVideoDuration,
  formatViewCount,
  parseIsoDurationToSeconds,
  upsertHistoryItem,
  YouTubeLibraryState,
  YouTubeVideoItem,
} from '../src/lib/youtubeUtils';
import {
  classifyGoogleYouTubeError,
  getYouTubeApiStatus,
  searchYouTubeVideosOfficial,
} from '../server/youtubeService';
import {
  detectBackgroundPlaybackRuntime,
  getNativeServiceState,
  isNativeBatteryOptimizationIgnored,
  isNativeNotificationPermissionGranted,
  isPermittedDirectAudioUrl,
  isPictureInPictureSupportedOnDevice,
  notifyNativeBackgroundStart,
  notifyNativeBackgroundStop,
  requestNativeAndroidPip,
  startNativeDirectAudio,
} from '../src/lib/youtubeBackgroundBridge';

test('extractYouTubeVideoId parses valid official YouTube URL formats and rejects unsafe input', () => {
  assert.equal(extractYouTubeVideoId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeVideoId('https://youtu.be/7Dcg2PVCqqo?si=abc123'), '7Dcg2PVCqqo');
  assert.equal(extractYouTubeVideoId('https://m.youtube.com/shorts/abcdefghijk'), 'abcdefghijk');
  assert.equal(extractYouTubeVideoId('https://www.youtube-nocookie.com/embed/1234567890_'), '1234567890_');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/live/ABCdef123_-'), 'ABCdef123_-');
  assert.equal(extractYouTubeVideoId('https://evil.example/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(extractYouTubeVideoId('javascript:alert(1)'), null);
  assert.equal(extractYouTubeVideoId('too-short'), null);
  assert.equal(extractYouTubeVideoId(''), null);
});

test('parseIsoDurationToSeconds and formatVideoDuration format YouTube durations accurately', () => {
  assert.equal(parseIsoDurationToSeconds('PT45S'), 45);
  assert.equal(parseIsoDurationToSeconds('PT3M15S'), 195);
  assert.equal(parseIsoDurationToSeconds('PT1H4M9S'), 3849);
  assert.equal(parseIsoDurationToSeconds('P1DT2H0M5S'), 93605);
  assert.equal(parseIsoDurationToSeconds('INVALID'), 0);

  assert.equal(formatVideoDuration(0), '0:00');
  assert.equal(formatVideoDuration(195), '3:15');
  assert.equal(formatVideoDuration(3849), '1:04:09');
});

test('formatViewCount and safe URL builders return clean outputs', () => {
  assert.equal(formatViewCount(999), '999');
  assert.equal(formatViewCount(12_400), '12.4K');
  assert.equal(formatViewCount(3_450_000), '3.5M');
  assert.equal(formatViewCount(2_100_000_000), '2.1B');
  assert.equal(formatViewCount(undefined), '');

  assert.equal(buildYouTubeThumbnail('dQw4w9WgXcQ'), 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
  assert.equal(buildYouTubeThumbnail('bad'), '');
  assert.equal(buildSafeYouTubeWatchUrl('dQw4w9WgXcQ'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(buildSafeYouTubeWatchUrl('bad'), 'https://www.youtube.com');
});

test('upsertHistoryItem preserves metadata and resume timestamp across updates', () => {
  const baseVideo: YouTubeVideoItem = {
    videoId: 'dQw4w9WgXcQ',
    title: 'Sample Official Track',
    channelTitle: 'Official Channel',
    thumbnailUrl: buildYouTubeThumbnail('dQw4w9WgXcQ'),
    durationSeconds: 213,
    durationFormatted: '3:33',
    embeddable: true,
  };
  const empty: YouTubeLibraryState = { history: [], favorites: [], playlists: [] };
  const first = upsertHistoryItem(empty, baseVideo, 95);
  assert.equal(first.history.length, 1);
  assert.equal(first.history[0].lastPositionSec, 95);

  // Placeholder title update must not overwrite real title or lose resume timestamp
  const second = upsertHistoryItem(
    first,
    {
      ...baseVideo,
      title: 'YouTube Video (dQw4w9WgXcQ)',
      channelTitle: 'YouTube',
      durationSeconds: 0,
      durationFormatted: '',
    },
    0
  );
  assert.equal(second.history.length, 1);
  assert.equal(second.history[0].title, 'Sample Official Track');
  assert.equal(second.history[0].channelTitle, 'Official Channel');
  assert.equal(second.history[0].lastPositionSec, 95);
});

test('YouTube service reports honest unconfigured state and throws 503 when YOUTUBE_API_KEY is missing', async () => {
  const prev = process.env.YOUTUBE_API_KEY;
  const prevData = process.env.YOUTUBE_DATA_API_KEY;
  const prevGoogle = process.env.GOOGLE_YOUTUBE_API_KEY;
  delete process.env.YOUTUBE_API_KEY;
  delete process.env.YOUTUBE_DATA_API_KEY;
  delete process.env.GOOGLE_YOUTUBE_API_KEY;
  try {
    const status = getYouTubeApiStatus();
    assert.equal(status.configured, false);
    assert.equal(status.searchAvailable, false);
    assert.equal(status.playbackAvailable, true);
    assert.equal(status.missingEnvVar, 'YOUTUBE_API_KEY');

    await assert.rejects(
      () => searchYouTubeVideosOfficial({ query: 'flutter tutorial' }),
      (err: unknown) => {
        const e = err as { status?: number; code?: string };
        return e.status === 503 && e.code === 'youtube_api_unconfigured';
      }
    );
  } finally {
    if (prev !== undefined) process.env.YOUTUBE_API_KEY = prev;
    if (prevData !== undefined) process.env.YOUTUBE_DATA_API_KEY = prevData;
    if (prevGoogle !== undefined) process.env.GOOGLE_YOUTUBE_API_KEY = prevGoogle;
  }
});

test('classifyGoogleYouTubeError distinguishes quota, disabled API, invalid key, and restrictions', () => {
  const quota = classifyGoogleYouTubeError(
    403,
    { error: { errors: [{ reason: 'quotaExceeded' }], message: 'Quota exceeded.' } },
    'search'
  );
  assert.equal(quota.status, 429);
  assert.equal(quota.code, 'youtube_quota_exceeded');

  const disabled = classifyGoogleYouTubeError(
    403,
    { error: { errors: [{ reason: 'accessNotConfigured' }], message: 'YouTube Data API v3 has not been used in project 123.' } },
    'search'
  );
  assert.equal(disabled.status, 503);
  assert.equal(disabled.code, 'youtube_api_disabled');

  const invalidKey = classifyGoogleYouTubeError(
    400,
    { error: { status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.' } },
    'search'
  );
  assert.equal(invalidKey.status, 503);
  assert.equal(invalidKey.code, 'youtube_key_invalid');

  const restricted = classifyGoogleYouTubeError(
    403,
    { error: { errors: [{ reason: 'ipRefererBlocked' }], message: 'Requests from referer <empty> are blocked.' } },
    'search'
  );
  assert.equal(restricted.status, 503);
  assert.equal(restricted.code, 'youtube_key_restricted');
});

test('youtubeBackgroundBridge defaults safely to web-pwa outside Android APK wrapper', () => {
  assert.equal(detectBackgroundPlaybackRuntime(), 'web-pwa');
  assert.equal(isPictureInPictureSupportedOnDevice(), false);
  assert.equal(getNativeServiceState(), null);
  assert.equal(isNativeBatteryOptimizationIgnored(), null);
  assert.equal(isNativeNotificationPermissionGranted(), null);
  assert.equal(
    notifyNativeBackgroundStart({
      title: 'Test Video',
      channel: 'Test Channel',
      isPlaying: true,
      positionSec: 12,
      durationSec: 180,
    }),
    false
  );
  assert.equal(notifyNativeBackgroundStop(), false);
  assert.equal(requestNativeAndroidPip(), false);
});

test('youtubeBackgroundBridge parses real Android service snapshot and respects boolean return values', () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  let running = false;
  (globalThis as Record<string, unknown>).window = {
    WaqasAndroidMediaPlaybackBridge: {
      isNativeBackgroundSupported: () => true,
      isPictureInPictureSupported: () => true,
      isBatteryOptimizationIgnored: () => false,
      hasNotificationPermission: () => false,
      getServiceStateJson: () =>
        JSON.stringify({
          active: running,
          playing: running,
          title: 'Live Track',
          channel: 'Official Artist',
          positionMs: 42000,
          durationMs: 210000,
        }),
      startBackgroundPlay: () => {
        running = true;
        return true;
      },
      stopBackgroundPlay: () => {
        running = false;
        return true;
      },
    },
  };
  try {
    assert.equal(detectBackgroundPlaybackRuntime(), 'native-android');
    assert.equal(isNativeBatteryOptimizationIgnored(), false);
    assert.equal(isNativeNotificationPermissionGranted(), false);
    assert.equal(getNativeServiceState()?.active, false);

    assert.equal(
      notifyNativeBackgroundStart({
        title: 'Live Track',
        channel: 'Official Artist',
        isPlaying: true,
        positionSec: 42,
        durationSec: 210,
      }),
      true
    );
    const activeSnap = getNativeServiceState();
    assert.equal(activeSnap?.active, true);
    assert.equal(activeSnap?.playing, true);
    assert.equal(activeSnap?.positionMs, 42000);

    assert.equal(notifyNativeBackgroundStop(), true);
    assert.equal(getNativeServiceState()?.active, false);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});

test('isPermittedDirectAudioUrl allows legal direct audio and strictly blocks YouTube streams', () => {
  assert.equal(isPermittedDirectAudioUrl('content://media/external/audio/media/42'), true);
  assert.equal(
    isPermittedDirectAudioUrl('https://appassets.androidplatform.net/waqas-media/audio/42'),
    true
  );
  assert.equal(isPermittedDirectAudioUrl('https://res.cloudinary.com/demo/video/upload/sample.mp3'), true);

  assert.equal(isPermittedDirectAudioUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), false);
  assert.equal(isPermittedDirectAudioUrl('https://youtu.be/dQw4w9WgXcQ'), false);
  assert.equal(isPermittedDirectAudioUrl('https://rr1---sn-abc.googlevideo.com/videoplayback'), false);
  assert.equal(isPermittedDirectAudioUrl('http://example.com/audio.mp3'), false);
  assert.equal(isPermittedDirectAudioUrl('javascript:alert(1)'), false);
  assert.equal(isPermittedDirectAudioUrl(''), false);
});

test('startNativeDirectAudio rejects YouTube URLs and forwards direct audio snapshot mode', () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  let calledUri: string | null = null;
  (globalThis as Record<string, unknown>).window = {
    WaqasAndroidMediaPlaybackBridge: {
      isNativeBackgroundSupported: () => true,
      isDirectAudioBackgroundSupported: () => true,
      getServiceStateJson: () =>
        JSON.stringify({
          active: calledUri !== null,
          playing: calledUri !== null,
          mode: 'direct-audio',
          exoPlayerActive: calledUri !== null,
          title: 'Local Track',
          channel: 'Artist',
          positionMs: 1000,
          durationMs: 120000,
        }),
      startDirectAudio: (uri: string) => {
        calledUri = uri;
        return true;
      },
    },
  };
  try {
    assert.equal(
      startNativeDirectAudio({
        uri: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        title: 'Blocked',
        artist: 'YouTube',
      }),
      false
    );
    assert.equal(calledUri, null);

    assert.equal(
      startNativeDirectAudio({
        uri: 'content://media/external/audio/media/99',
        title: 'Local Track',
        artist: 'Artist',
        positionSec: 1,
        durationSec: 120,
      }),
      true
    );
    assert.equal(calledUri, 'content://media/external/audio/media/99');
    const snap = getNativeServiceState();
    assert.equal(snap?.mode, 'direct-audio');
    assert.equal(snap?.exoPlayerActive, true);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});
