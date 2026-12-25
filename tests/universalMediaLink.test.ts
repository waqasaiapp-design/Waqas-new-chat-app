import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatPlatformLabel,
  parseUniversalMediaUrl,
} from '../src/lib/universalMediaLink';
import { resolveUniversalMediaEmbed } from '../server/universalEmbedService';

describe('universalMediaLink parser', () => {
  it('parses YouTube standard, youtu.be, and Shorts URLs', () => {
    const watch = parseUniversalMediaUrl('https://www.youtube.com/watch?v=M7lc1UVf-VE');
    assert.equal(watch.ok, true);
    if (watch.ok) {
      assert.equal(watch.platform, 'youtube');
      assert.equal(watch.kind, 'video');
      assert.equal(watch.aspectRatio, '16:9');
      assert.equal(watch.mediaId, 'M7lc1UVf-VE');
      assert.ok(watch.embedUrl?.startsWith('https://www.youtube.com/embed/M7lc1UVf-VE'));
    }

    const shortUrl = parseUniversalMediaUrl('youtu.be/M7lc1UVf-VE');
    assert.equal(shortUrl.ok, true);
    if (shortUrl.ok) {
      assert.equal(shortUrl.platform, 'youtube');
      assert.equal(shortUrl.mediaId, 'M7lc1UVf-VE');
    }

    const shorts = parseUniversalMediaUrl('https://youtube.com/shorts/aqz-KE-bpKQ?feature=share');
    assert.equal(shorts.ok, true);
    if (shorts.ok) {
      assert.equal(shorts.platform, 'youtube');
      assert.equal(shorts.kind, 'short');
      assert.equal(shorts.aspectRatio, '9:16');
      assert.equal(shorts.canonicalUrl, 'https://www.youtube.com/shorts/aqz-KE-bpKQ');
      assert.equal(formatPlatformLabel(shorts.platform, shorts.kind), 'YouTube Short');
    }
  });

  it('parses TikTok standard and short share links and rejects photo slideshows clearly', () => {
    const std = parseUniversalMediaUrl('https://www.tiktok.com/@scout2015/video/6718335390845095173');
    assert.equal(std.ok, true);
    if (std.ok) {
      assert.equal(std.platform, 'tiktok');
      assert.equal(std.kind, 'video');
      assert.equal(std.aspectRatio, '9:16');
      assert.equal(std.mediaId, '6718335390845095173');
      assert.ok(std.embedUrl?.startsWith('https://www.tiktok.com/player/v1/6718335390845095173'));
      assert.equal(std.needsRedirectResolution, false);
    }

    const vm = parseUniversalMediaUrl('https://vm.tiktok.com/ZM8abc123/');
    assert.equal(vm.ok, true);
    if (vm.ok) {
      assert.equal(vm.platform, 'tiktok');
      assert.equal(vm.needsRedirectResolution, true);
    }

    const photo = parseUniversalMediaUrl('https://www.tiktok.com/@user/photo/7123456789012345678');
    assert.equal(photo.ok, false);
    if (!photo.ok) {
      assert.ok(photo.reason.toLowerCase().includes('slideshow'));
    }
  });

  it('parses Facebook public videos, Reels, mobile hosts, pcb/vb, story, fb.watch, and share links', () => {
    const fbVid = parseUniversalMediaUrl('https://m.facebook.com/facebook/videos/10153231379946729/?mibextid=123');
    assert.equal(fbVid.ok, true);
    if (fbVid.ok) {
      assert.equal(fbVid.platform, 'facebook');
      assert.equal(fbVid.kind, 'video');
      assert.equal(fbVid.aspectRatio, '16:9');
      assert.equal(fbVid.canonicalUrl, 'https://www.facebook.com/facebook/videos/10153231379946729/');
      assert.ok(fbVid.embedUrl?.startsWith('https://www.facebook.com/plugins/video.php?href='));
    }

    const fbReel = parseUniversalMediaUrl('https://web.facebook.com/somepage/reel/123456789012345/?s=single_unit');
    assert.equal(fbReel.ok, true);
    if (fbReel.ok) {
      assert.equal(fbReel.platform, 'facebook');
      assert.equal(fbReel.kind, 'reel');
      assert.equal(fbReel.aspectRatio, '9:16');
      assert.equal(fbReel.canonicalUrl, 'https://www.facebook.com/reel/123456789012345/');
      assert.equal(formatPlatformLabel(fbReel.platform, fbReel.kind), 'Facebook Reel');
      assert.ok(fbReel.embedUrl?.includes('width=360'));
    }

    const fbWatch = parseUniversalMediaUrl('https://www.facebook.com/watch/?v=10153231379946729&ref=sharing');
    assert.equal(fbWatch.ok, true);
    if (fbWatch.ok) {
      assert.equal(fbWatch.canonicalUrl, 'https://www.facebook.com/watch/?v=10153231379946729');
    }

    const fbShareR = parseUniversalMediaUrl('https://www.facebook.com/share/r/1AbCdEfGhI/');
    assert.equal(fbShareR.ok, true);
    if (fbShareR.ok) {
      assert.equal(fbShareR.platform, 'facebook');
      assert.equal(fbShareR.kind, 'reel');
      assert.equal(fbShareR.needsRedirectResolution, true);
    }

    const fbShort = parseUniversalMediaUrl('https://fb.watch/abc123XYZ/');
    assert.equal(fbShort.ok, true);
    if (fbShort.ok) {
      assert.equal(fbShort.platform, 'facebook');
      assert.equal(fbShort.needsRedirectResolution, true);
    }

    const fbWrapped = parseUniversalMediaUrl(
      'https://l.facebook.com/l.php?u=' + encodeURIComponent('https://www.youtube.com/watch?v=M7lc1UVf-VE')
    );
    assert.equal(fbWrapped.ok, true);
    if (fbWrapped.ok) {
      assert.equal(fbWrapped.platform, 'youtube');
      assert.equal(fbWrapped.mediaId, 'M7lc1UVf-VE');
    }
  });

  it('rejects unsupported platforms, credentials, and malformed links', () => {
    assert.equal(parseUniversalMediaUrl('https://example.com/video').ok, false);
    assert.equal(parseUniversalMediaUrl('javascript:alert(1)').ok, false);
    assert.equal(parseUniversalMediaUrl('https://user:pass@youtube.com/watch?v=M7lc1UVf-VE').ok, false);
    assert.equal(parseUniversalMediaUrl('https://www.youtube.com/watch?v=bad').ok, false);
    assert.equal(parseUniversalMediaUrl('').ok, false);
  });
});

describe('universalEmbedService', () => {
  it('detects unavailable YouTube video on 404/401', async () => {
    const mock404: typeof fetch = async () => new Response('Not Found', { status: 404 });
    const res404 = await resolveUniversalMediaEmbed(
      'https://www.youtube.com/watch?v=AAAAAAAAAAA',
      mock404
    );
    assert.equal(res404.ok, true);
    if (res404.ok) {
      assert.equal(res404.embedStatus, 'unavailable');
      assert.ok(res404.statusMessage?.toLowerCase().includes('private or deleted'));
    }

    const mock401: typeof fetch = async () => new Response('Unauthorized', { status: 401 });
    const res401 = await resolveUniversalMediaEmbed(
      'https://www.youtube.com/watch?v=M7lc1UVf-VE',
      mock401
    );
    assert.equal(res401.ok, true);
    if (res401.ok) {
      assert.equal(res401.embedStatus, 'unavailable');
      assert.ok(res401.statusMessage?.toLowerCase().includes('embedding is disabled'));
    }
  });

  it('returns ok with metadata for embeddable YouTube video', async () => {
    const mockOk: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          title: 'Demo Video',
          author_name: 'Google Developers',
          thumbnail_url: 'https://i.ytimg.com/vi/M7lc1UVf-VE/hqdefault.jpg',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    const res = await resolveUniversalMediaEmbed(
      'https://www.youtube.com/watch?v=M7lc1UVf-VE',
      mockOk
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.embedStatus, 'ok');
      assert.equal(res.title, 'Demo Video');
      assert.equal(res.authorName, 'Google Developers');
    }
  });

  it('blocks off-domain redirects when resolving TikTok short links', async () => {
    const mockEvilRedirect: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { Location: 'https://evil.example.com/phishing' },
      });
    const res = await resolveUniversalMediaEmbed('https://vm.tiktok.com/ZM8abc/', mockEvilRedirect);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.embedStatus, 'unavailable');
    }
  });

  it('honestly explains unresolved Facebook share/r links and login walls instead of falsely calling them deleted', async () => {
    const mockLoginRedirect: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { Location: 'https://www.facebook.com/login/?next=https%3A%2F%2Fwww.facebook.com%2Fshare%2Fr%2Fabc' },
      });
    const res = await resolveUniversalMediaEmbed(
      'https://www.facebook.com/share/r/1AbCdEf/',
      mockLoginRedirect
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.embedStatus, 'unavailable');
      assert.ok(res.statusMessage?.toLowerCase().includes('login'));
      assert.ok(res.canonicalUrl.startsWith('https://www.facebook.com/share/r/'));
    }
  });

  it('detects unavailable Facebook video when plugin reports unavailable without manifest', async () => {
    const mockUnavailable: typeof fetch = async () =>
      new Response('<div>This video may no longer exist or you do not have permission to view it.</div>', {
        status: 200,
      });
    const res = await resolveUniversalMediaEmbed(
      'https://www.facebook.com/facebook/videos/9999999999999999999/',
      mockUnavailable
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.embedStatus, 'unavailable');
    }
  });

  it('resolves Facebook share/r link to canonical /reel/<id>/ and checks official plugin', async () => {
    let call = 0;
    const mockFetch: typeof fetch = async (input) => {
      call += 1;
      const url = String(input);
      if (call === 1) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://m.facebook.com/reel/10153231379946729/?wtsid=rdr_123' },
        });
      }
      assert.ok(url.includes('plugins/video.php'));
      assert.ok(url.includes(encodeURIComponent('https://www.facebook.com/reel/10153231379946729/')));
      return new Response('<html>dash_manifest</html>', { status: 200 });
    };
    const res = await resolveUniversalMediaEmbed('https://www.facebook.com/share/r/1ValidReel/', mockFetch);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.embedStatus, 'ok');
      assert.equal(res.kind, 'reel');
      assert.equal(res.canonicalUrl, 'https://www.facebook.com/reel/10153231379946729/');
    }
  });

  it('extracts canonical Facebook Reel URL from HTTP 200 HTML og:url metadata', async () => {
    let call = 0;
    const mockFetch: typeof fetch = async () => {
      call += 1;
      if (call === 1) {
        return new Response(
          '<html><head><meta property="og:url" content="https://www.facebook.com/reel/10153231379946729/" /></head></html>',
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      return new Response('<html>dash_manifest</html>', { status: 200 });
    };
    const res = await resolveUniversalMediaEmbed('https://www.facebook.com/share/r/1HtmlOg/', mockFetch);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.embedStatus, 'ok');
      assert.equal(res.kind, 'reel');
      assert.equal(res.canonicalUrl, 'https://www.facebook.com/reel/10153231379946729/');
    }
  });

  it('loads official Facebook plugin directly when share link cannot be resolved server-side (non-login)', async () => {
    const mockBlocked: typeof fetch = async () =>
      new Response('<html><body>no meta tags</body></html>', { status: 200 });
    const res = await resolveUniversalMediaEmbed('https://www.facebook.com/share/v/1ShareLink/', mockBlocked);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.embedStatus, 'unverified');
      assert.ok(res.embedUrl?.startsWith('https://www.facebook.com/plugins/video.php?href='));
      assert.ok(res.embedUrl?.includes(encodeURIComponent('https://www.facebook.com/share/v/1ShareLink/')));
    }
  });

  it('detects Facebook copyright/ownership embed block with HTML-encoded apostrophe', async () => {
    const mockCopyrightBlock: typeof fetch = async () =>
      new Response(
        '<div>Unavailable: This video can&#039;t be embedded because it may contain content owned by someone else.</div>',
        { status: 200 }
      );
    const res = await resolveUniversalMediaEmbed(
      'https://www.facebook.com/reel/123456789012345/',
      mockCopyrightBlock
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.embedStatus, 'unavailable');
      assert.ok(res.statusMessage?.toLowerCase().includes('owned by someone else'));
    }
  });

  it('detects Facebook copyright/ownership block on unresolved /share/r/ link via plugins/video.php', async () => {
    const mockShareBlock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('plugins/video.php')) {
        return new Response(
          "<div>This video can't be embedded because it may contain content owned by someone else.</div>",
          { status: 200 }
        );
      }
      return new Response('<html><body>no meta tags</body></html>', { status: 200 });
    };
    const res = await resolveUniversalMediaEmbed(
      'https://www.facebook.com/share/r/1CopyrightReel/',
      mockShareBlock
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.embedStatus, 'unavailable');
      assert.equal(res.embedUrl, undefined);
      assert.ok(res.statusMessage?.toLowerCase().includes('owned by someone else'));
    }
  });
});
