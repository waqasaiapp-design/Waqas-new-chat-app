import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildSocialVideoFilename,
  detectSocialVideoLink,
  extractYouTubeVideoId,
  formatVideoBytes,
  getYouTubeEmbedUrl,
  getYouTubeThumbnailUrl,
  isUnsupportedVideoPlatformUrl,
  safeThumbnailUrl,
  validateSafePublicUrlFormat,
} from '../src/lib/socialVideoLink';
import {
  extractFacebookPlayableVideo,
  extractOgVideoFromHtml,
  extractTikTokUniversalData,
  extractYouTubePlayerData,
  isFacebookMediaHost,
  isPrivateOrReservedIp,
  isTikTokMediaHost,
  isYouTubeMediaHost,
} from '../server/socialVideoResolver';

describe('socialVideoLink detection & URL safety', () => {
  it('detects TikTok public video links and short links', () => {
    const full = detectSocialVideoLink('Check this out https://www.tiktok.com/@creator/video/7123456789012345678!');
    assert.ok(full);
    assert.equal(full?.platform, 'tiktok');
    assert.equal(full?.url, 'https://www.tiktok.com/@creator/video/7123456789012345678');

    const shortVm = detectSocialVideoLink('https://vm.tiktok.com/ZMabc123/');
    assert.equal(shortVm?.platform, 'tiktok');

    const shortVt = detectSocialVideoLink('https://vt.tiktok.com/ZSxyz987/');
    assert.equal(shortVt?.platform, 'tiktok');
  });

  it('detects Facebook public videos, Reels, watch, share, and fb.watch links', () => {
    const reel = detectSocialVideoLink('https://www.facebook.com/reel/123456789012345');
    assert.equal(reel?.platform, 'facebook');
    assert.equal(reel?.isReel, true);
    assert.equal(reel?.label, 'Facebook Reel');

    const video = detectSocialVideoLink('https://www.facebook.com/somepage/videos/987654321/');
    assert.equal(video?.platform, 'facebook');
    assert.equal(video?.isReel, false);

    const watch = detectSocialVideoLink('https://m.facebook.com/watch/?v=1122334455');
    assert.equal(watch?.platform, 'facebook');

    const fbWatch = detectSocialVideoLink('https://fb.watch/abcd1234EF/');
    assert.equal(fbWatch?.platform, 'facebook');

    const shareReel = detectSocialVideoLink('https://www.facebook.com/share/r/1AbCdEfGh/');
    assert.equal(shareReel?.platform, 'facebook');
    assert.equal(shareReel?.isReel, true);
  });

  it('detects direct MP4, WebM, MOV, M4V, and 3GP video URLs', () => {
    const mp4 = detectSocialVideoLink('https://cdn.example.com/clips/sample.mp4?token=abc');
    assert.equal(mp4?.platform, 'direct');
    assert.equal(mp4?.label, 'Direct Video Link');

    assert.equal(detectSocialVideoLink('https://example.org/v/demo.webm')?.platform, 'direct');
    assert.equal(detectSocialVideoLink('https://example.org/v/demo.mov')?.platform, 'direct');
    assert.equal(detectSocialVideoLink('https://example.org/v/demo.3gp')?.platform, 'direct');
  });

  it('detects YouTube Shorts, watch, and youtu.be links', () => {
    const shortLink = detectSocialVideoLink('https://youtube.com/shorts/VzqH_zcNPxE?si=jJQ3lv49r37u5zDh');
    assert.equal(shortLink?.platform, 'youtube');
    assert.equal(shortLink?.isReel, true);
    assert.equal(shortLink?.label, 'YouTube Short');

    const watchLink = detectSocialVideoLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.equal(watchLink?.platform, 'youtube');
    assert.equal(watchLink?.isReel, false);
    assert.equal(watchLink?.label, 'YouTube Video');

    const shortHost = detectSocialVideoLink('https://youtu.be/dQw4w9WgXcQ');
    assert.equal(shortHost?.platform, 'youtube');

    assert.equal(extractYouTubeVideoId('https://youtube.com/shorts/xiMyvEsw6Jg?si=olee-nlR1K8yj1aO'), 'xiMyvEsw6Jg');
    assert.equal(extractYouTubeVideoId('Check this https://www.youtube.com/watch?v=VzqH_zcNPxE nice'), 'VzqH_zcNPxE');
    assert.equal(extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(extractYouTubeVideoId('https://evil.example.com/shorts/xiMyvEsw6Jg'), null);
    assert.equal(extractYouTubeVideoId('https://youtube.com/shorts/bad'), null);
    assert.equal(getYouTubeEmbedUrl('xiMyvEsw6Jg'), 'https://www.youtube.com/embed/xiMyvEsw6Jg?rel=0&playsinline=1&modestbranding=1');
    assert.equal(getYouTubeEmbedUrl('../evil'), '');
    assert.equal(getYouTubeThumbnailUrl('xiMyvEsw6Jg'), 'https://i.ytimg.com/vi/xiMyvEsw6Jg/hqdefault.jpg');
  });

  it('rejects unsupported, non-http, credentialed, and private-host URLs', () => {
    assert.equal(detectSocialVideoLink('Hello world! Just a normal status.'), null);
    assert.equal(isUnsupportedVideoPlatformUrl('https://www.instagram.com/reel/abc/'), 'Instagram');

    assert.equal(validateSafePublicUrlFormat('javascript:alert(1)'), null);
    assert.equal(validateSafePublicUrlFormat('data:video/mp4;base64,AAAA'), null);
    assert.equal(validateSafePublicUrlFormat('file:///etc/passwd'), null);
    assert.equal(validateSafePublicUrlFormat('https://user:pass@example.com/a.mp4'), null);
    assert.equal(validateSafePublicUrlFormat('http://127.0.0.1/a.mp4'), null);
    assert.equal(validateSafePublicUrlFormat('http://localhost:3000/a.mp4'), null);
    assert.equal(validateSafePublicUrlFormat('http://169.254.169.254/latest/meta-data/'), null);
    assert.equal(validateSafePublicUrlFormat('http://10.0.0.5/video.mp4'), null);
    assert.equal(validateSafePublicUrlFormat('http://192.168.1.10/video.mp4'), null);
    assert.equal(validateSafePublicUrlFormat('http://example.com:8080/video.mp4'), null);
  });

  it('sanitizes thumbnails and filenames safely', () => {
    assert.ok(safeThumbnailUrl('https://p16-sign.tiktokcdn.com/thumb.jpg').startsWith('https://'));
    assert.equal(safeThumbnailUrl('http://example.com/thumb.jpg'), '');
    assert.equal(safeThumbnailUrl('javascript:alert(1)'), '');
    assert.equal(safeThumbnailUrl('https://127.0.0.1/thumb.jpg'), '');

    assert.equal(buildSocialVideoFilename('tiktok', 'video/mp4', 'Hello World!'), 'tiktok-hello-world.mp4');
    assert.equal(buildSocialVideoFilename('facebook', 'video/webm'), 'facebook-status-video.webm');
    assert.equal(formatVideoBytes(1536), '1.5 KB');
    assert.equal(formatVideoBytes(5 * 1024 * 1024), '5.0 MB');
  });
});

describe('socialVideoResolver SSRF & HTML metadata guards', () => {
  it('blocks loopback, private, link-local, metadata, and reserved IPv4/IPv6 addresses', () => {
    const blocked = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '127.1.2.3',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.0.1',
      '224.0.0.1',
      '::1',
      '::',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.5',
      '::ffff:7f00:1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
      '64:ff9b::127.0.0.1',
    ];
    for (const ip of blocked) {
      assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${ip} to be blocked`);
    }

    assert.equal(isPrivateOrReservedIp('1.1.1.1'), false);
    assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
    assert.equal(isPrivateOrReservedIp('172.32.0.1'), false);
    assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);
  });

  it('extracts legitimate og:video:secure_url metadata and rejects auth-wall HTML', () => {
    const okHtml = `
      <html><head>
        <meta property="og:title" content="Sunset &amp; Ocean" />
        <meta property="og:image" content="https://cdn.example.com/thumb.jpg" />
        <meta property="og:video:secure_url" content="https://cdn.example.com/clip.mp4?a=1&amp;b=2" />
      </head></html>
    `;
    const meta = extractOgVideoFromHtml(okHtml, 'https://www.facebook.com/reel/123');
    assert.equal(meta.videoUrl, 'https://cdn.example.com/clip.mp4?a=1&b=2');
    assert.equal(meta.thumbnailUrl, 'https://cdn.example.com/thumb.jpg');
    assert.equal(meta.title, 'Sunset & Ocean');
    assert.equal(meta.looksLikeAuthWall, false);

    const loginHtml = `
      <html><head><title>Log in to Facebook</title></head>
      <body>Please log in to Facebook to continue.</body></html>
    `;
    const blockedMeta = extractOgVideoFromHtml(loginHtml, 'https://www.facebook.com/reel/123');
    assert.equal(blockedMeta.videoUrl, '');
    assert.equal(blockedMeta.looksLikeAuthWall, true);

    const embedHtml = `
      <html><head>
        <meta property="og:video" content="https://www.tiktok.com/embed/v2/123456" />
      </head></html>
    `;
    const embedMeta = extractOgVideoFromHtml(embedHtml, 'https://www.tiktok.com/@u/video/123456');
    assert.equal(embedMeta.videoUrl, '');
  });

  it('extracts public TikTok video URLs from __UNIVERSAL_DATA_FOR_REHYDRATION__ and rejects private items', () => {
    const mobilePayload = {
      __DEFAULT_SCOPE__: {
        'webapp.reflow.video.detail': {
          itemInfo: {
            itemStruct: {
              desc: 'Morning view #viral',
              privateItem: false,
              video: {
                playAddr: 'https://v16-webapp-prime.tiktok.com/video/tos/test.mp4',
                cover: 'https://p16-common-sign.tiktokcdn.com/cover.jpg',
              },
            },
          },
        },
      },
    };
    const mobileHtml = `<html><head><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(mobilePayload)}</script></head></html>`;
    const parsedMobile = extractTikTokUniversalData(mobileHtml);
    assert.ok(parsedMobile);
    assert.equal(parsedMobile?.isPrivate, false);
    assert.equal(parsedMobile?.title, 'Morning view #viral');
    assert.equal(parsedMobile?.videoUrl, 'https://v16-webapp-prime.tiktok.com/video/tos/test.mp4');
    assert.equal(parsedMobile?.thumbnailUrl, 'https://p16-common-sign.tiktokcdn.com/cover.jpg');

    const privatePayload = {
      __DEFAULT_SCOPE__: {
        'webapp.video-detail': {
          itemInfo: {
            itemStruct: {
              desc: 'Private clip',
              privateItem: true,
              video: {
                playAddr: 'https://v16-webapp-prime.tiktok.com/video/tos/private.mp4',
              },
            },
          },
        },
      },
    };
    const privateHtml = `<html><head><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">${JSON.stringify(privatePayload)}</script></head></html>`;
    const parsedPrivate = extractTikTokUniversalData(privateHtml);
    assert.equal(parsedPrivate?.isPrivate, true);
    assert.equal(parsedPrivate?.videoUrl, '');

    // Cookie/referer host scoping checks
    assert.equal(isTikTokMediaHost('v16-webapp-prime.tiktok.com'), true);
    assert.equal(isTikTokMediaHost('p16-common-sign.tiktokcdn.com'), true);
    assert.equal(isTikTokMediaHost('evil.example.com'), false);
    assert.equal(isTikTokMediaHost('tiktok.com.evil.example'), false);
  });

  it('extracts Facebook playable video URLs from public page JSON and rejects non-Facebook hosts', () => {
    const fbHtml = `
      <html><head>
        <meta property="og:title" content="Poetry &#xb7; &#x1f979; clip" />
        <meta property="og:image" content="https://scontent.xx.fbcdn.net/v/thumb.jpg" />
      </head><body>
        <script>{"browser_native_hd_url":"https:\\/\\/video.xx.fbcdn.net\\/o1\\/hd.mp4","browser_native_sd_url":"https:\\/\\/video.xx.fbcdn.net\\/o1\\/sd.mp4"}</script>
      </body></html>
    `;
    const fb = extractFacebookPlayableVideo(fbHtml);
    assert.ok(fb);
    assert.equal(fb?.videoUrl, 'https://video.xx.fbcdn.net/o1/hd.mp4');
    assert.equal(fb?.thumbnailUrl, 'https://scontent.xx.fbcdn.net/v/thumb.jpg');
    assert.equal(fb?.title, 'Poetry · 🥹 clip');

    const badFbHtml = `<script>{"browser_native_hd_url":"https:\\/\\/evil.example.com\\/x.mp4"}</script>`;
    assert.equal(extractFacebookPlayableVideo(badFbHtml), null);

    assert.equal(isFacebookMediaHost('video-sin2-1.xx.fbcdn.net'), true);
    assert.equal(isFacebookMediaHost('evil.example.com'), false);
  });

  it('parses YouTube player metadata honestly and rejects LOGIN_REQUIRED or foreign stream hosts', () => {
    const loginResp = {
      playabilityStatus: {
        status: 'LOGIN_REQUIRED',
        reason: 'Sign in to confirm you’re not a bot',
      },
    };
    const loginHtml = `<html><body><script>var ytInitialPlayerResponse = ${JSON.stringify(loginResp)};</script></body></html>`;
    const parsedLogin = extractYouTubePlayerData(loginHtml);
    assert.equal(parsedLogin?.status, 'LOGIN_REQUIRED');
    assert.equal(parsedLogin?.videoUrl, '');

    const okResp = {
      playabilityStatus: { status: 'OK' },
      videoDetails: {
        title: 'Sample Short',
        thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/abc/hqdefault.jpg' }] },
      },
      streamingData: {
        formats: [{ url: 'https://rr1---sn.googlevideo.com/videoplayback?id=1', mimeType: 'video/mp4; codecs="avc1"' }],
      },
    };
    const okHtml = `<html><body><script>var ytInitialPlayerResponse = ${JSON.stringify(okResp)};</script></body></html>`;
    const parsedOk = extractYouTubePlayerData(okHtml);
    assert.equal(parsedOk?.title, 'Sample Short');
    assert.equal(parsedOk?.videoUrl, 'https://rr1---sn.googlevideo.com/videoplayback?id=1');
    assert.equal(parsedOk?.thumbnailUrl, 'https://i.ytimg.com/vi/abc/hqdefault.jpg');

    assert.equal(isYouTubeMediaHost('rr1---sn.googlevideo.com'), true);
    assert.equal(isYouTubeMediaHost('evil.example.com'), false);
  });
});
