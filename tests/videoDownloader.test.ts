import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDownloaderFilename,
  detectDownloaderLink,
  formatDownloaderBytes,
  formatDownloaderDuration,
  isInstagramMediaHost,
  normalizeQualityTag,
  validateDownloaderUrl,
} from '../src/lib/videoDownloaderUtils';
import {
  extractFacebookDownloadFormats,
  extractInstagramDownloadFormats,
  extractTikTokDownloadFormats,
  extractYouTubeDownloadFormats,
  getCachedDownloadFormat,
} from '../server/videoDownloaderService';

describe('videoDownloaderUtils platform detection & helpers', () => {
  it('detects YouTube, TikTok, Facebook, Instagram, and direct MP4 links', () => {
    assert.equal(
      detectDownloaderLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ')?.platform,
      'youtube'
    );
    const ytShort = detectDownloaderLink('https://youtube.com/shorts/xiMyvEsw6Jg?si=abc');
    assert.equal(ytShort?.platform, 'youtube');
    assert.equal(ytShort?.isShortOrReel, true);

    assert.equal(
      detectDownloaderLink('https://vt.tiktok.com/ZSYabc123/')?.platform,
      'tiktok'
    );
    assert.equal(
      detectDownloaderLink('https://www.tiktok.com/@creator/video/7123456789012345678')?.platform,
      'tiktok'
    );

    const fbShare = detectDownloaderLink('https://www.facebook.com/share/v/1AA55KkhbV/');
    assert.equal(fbShare?.platform, 'facebook');
    assert.equal(fbShare?.kindLabel, 'Facebook Video');

    const fbReel = detectDownloaderLink('https://www.facebook.com/reel/9876543210/');
    assert.equal(fbReel?.platform, 'facebook');
    assert.equal(fbReel?.isShortOrReel, true);

    const igReel = detectDownloaderLink('https://www.instagram.com/reel/Cxyz12345/');
    assert.equal(igReel?.platform, 'instagram');
    assert.equal(igReel?.isShortOrReel, true);

    assert.equal(
      detectDownloaderLink('https://cdn.example.com/clips/sample.mp4?token=1')?.platform,
      'direct'
    );
  });

  it('rejects private, local, and unsafe schemes', () => {
    assert.equal(validateDownloaderUrl('http://127.0.0.1/video.mp4'), null);
    assert.equal(validateDownloaderUrl('http://localhost:3000/video.mp4'), null);
    assert.equal(validateDownloaderUrl('http://169.254.169.254/latest/meta-data/'), null);
    assert.equal(validateDownloaderUrl('javascript:alert(1)'), null);
    assert.equal(validateDownloaderUrl('file:///etc/passwd'), null);
    assert.equal(detectDownloaderLink('http://192.168.1.10/movie.mp4'), null);
  });

  it('normalizes quality tags, filenames, bytes, and duration cleanly', () => {
    assert.equal(normalizeQualityTag(360), '360p');
    assert.equal(normalizeQualityTag(480), '480p');
    assert.equal(normalizeQualityTag(720), '720p');
    assert.equal(normalizeQualityTag(1080), '1080p');
    assert.equal(normalizeQualityTag(undefined), 'source');

    assert.equal(
      buildDownloaderFilename('tiktok', 'My Sample Clip!', '720p', 'video/mp4'),
      'tiktok-my-sample-clip-720p.mp4'
    );
    assert.equal(
      buildDownloaderFilename('direct', '', 'source', 'video/webm'),
      'direct-video.webm'
    );
    assert.equal(formatDownloaderBytes(5 * 1024 * 1024), '5.0 MB');
    assert.equal(formatDownloaderDuration(125), '2:05');
    assert.equal(isInstagramMediaHost('scontent.cdninstagram.com'), true);
    assert.equal(isInstagramMediaHost('evil.example.com'), false);
  });
});

describe('videoDownloaderService format parsers & isolation', () => {
  it('extracts progressive non-ciphered YouTube formats and rejects LOGIN_REQUIRED or foreign hosts', () => {
    const htmlOk = `<script>var ytInitialPlayerResponse = ${JSON.stringify({
      playabilityStatus: { status: 'OK' },
      videoDetails: { title: 'Test Clip', author: 'Creator', lengthSeconds: '42' },
      streamingData: {
        formats: [
          {
            url: 'https://rr1---sn.googlevideo.com/videoplayback?itag=22',
            mimeType: 'video/mp4; codecs="avc1.64001F"',
            height: 720,
            qualityLabel: '720p',
            contentLength: '1234567',
          },
          {
            url: 'https://evil.example.com/fake.mp4',
            mimeType: 'video/mp4',
            height: 1080,
          },
        ],
      },
    })};</script>`;
    const parsedOk = extractYouTubeDownloadFormats(htmlOk);
    assert.equal(parsedOk?.title, 'Test Clip');
    assert.equal(parsedOk?.candidates.length, 1);
    assert.equal(parsedOk?.candidates[0].qualityTag, '720p');

    const htmlLocked = `<script>var ytInitialPlayerResponse = ${JSON.stringify({
      playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' },
      videoDetails: { title: 'Locked Clip' },
    })};</script>`;
    const parsedLocked = extractYouTubeDownloadFormats(htmlLocked);
    assert.equal(parsedLocked?.status, 'LOGIN_REQUIRED');
    assert.equal(parsedLocked?.candidates.length, 0);
  });

  it('extracts TikTok multi-bitrate public videos and rejects private items', () => {
    const html = `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
      __DEFAULT_SCOPE__: {
        'webapp.video-detail': {
          itemInfo: {
            itemStruct: {
              desc: 'Public TikTok',
              privateItem: false,
              author: { nickname: 'Waqas' },
              video: {
                duration: 18,
                height: 1080,
                bitrateInfo: [
                  {
                    PlayAddr: {
                      Height: 720,
                      DataSize: 2048000,
                      UrlList: ['https://v16-webapp.tiktokcdn.com/clip-720.mp4'],
                    },
                  },
                ],
                playAddr: 'https://v16-webapp.tiktokcdn.com/clip-1080.mp4',
              },
            },
          },
        },
      },
    })}</script>`;
    const out = extractTikTokDownloadFormats(html);
    assert.equal(out?.isPrivate, false);
    assert.equal(out?.candidates.length, 2);
    assert.equal(out?.candidates[0].qualityTag, '720p');

    const privHtml = `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
      __DEFAULT_SCOPE__: {
        'webapp.video-detail': {
          itemInfo: { itemStruct: { privateItem: true } },
        },
      },
    })}</script>`;
    assert.equal(extractTikTokDownloadFormats(privHtml)?.isPrivate, true);
  });

  it('extracts Facebook HD/SD public formats and ignores foreign hosts', () => {
    const html = `<meta property="og:title" content="FB Reel">
      <script>{"browser_native_hd_url":"https:\\/\\/video.fxxx1-1.fna.fbcdn.net\\/hd.mp4","browser_native_sd_url":"https:\\/\\/video.fxxx1-1.fna.fbcdn.net\\/sd.mp4","hd_src":"https:\\/\\/evil.example.com\\/bad.mp4"}</script>`;
    const fb = extractFacebookDownloadFormats(html);
    assert.equal(fb.title, 'FB Reel');
    assert.equal(fb.candidates.length, 2);
    assert.ok(fb.candidates.some((c) => c.qualityTag === '720p'));
    assert.ok(fb.candidates.some((c) => c.qualityTag === '360p'));
  });

  it('extracts Instagram public og:video or reports auth wall honestly', () => {
    const htmlPublic = `<meta property="og:title" content="IG Public"><meta property="og:video:secure_url" content="https://scontent.cdninstagram.com/v/public.mp4">`;
    const igOk = extractInstagramDownloadFormats(htmlPublic, 'https://www.instagram.com/reel/abc/');
    assert.equal(igOk.candidates.length, 1);
    assert.equal(igOk.looksLikeAuthWall, false);

    const htmlWall = `<html><title>Login • Instagram</title><body>Log in to Instagram /accounts/login</body></html>`;
    const igWall = extractInstagramDownloadFormats(htmlWall, 'https://www.instagram.com/reel/abc/');
    assert.equal(igWall.candidates.length, 0);
    assert.equal(igWall.looksLikeAuthWall, true);
  });

  it('returns null for unknown format IDs so arbitrary URLs cannot be proxied', () => {
    assert.equal(getCachedDownloadFormat('00000000000000000000000000000000', 'uid-a'), null);
  });
});
