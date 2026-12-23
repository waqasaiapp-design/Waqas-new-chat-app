import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractTrackTitleFromUrl,
  formatMusicDuration,
  isBlockedProtectedMusicHost,
  isPermittedDirectMusicUrl,
} from '../src/lib/musicPlayerUtils';
import {
  buildAudiusStreamUrl,
  fetchTrendingFreeMusic,
  normalizeAudiusTrack,
  searchFreeMusic,
  type RawAudiusTrack,
} from '../server/freeMusicService';

describe('musicPlayerUtils', () => {
  it('permits legitimate direct HTTPS audio URLs', () => {
    const res = isPermittedDirectMusicUrl('https://cdn.example.com/music/track_01.mp3');
    assert.equal(res.ok, true);
    assert.equal(res.url, 'https://cdn.example.com/music/track_01.mp3');
  });

  it('rejects HTTP, credentials, private IPs, and malformed URLs', () => {
    assert.equal(isPermittedDirectMusicUrl('http://cdn.example.com/a.mp3').ok, false);
    assert.equal(isPermittedDirectMusicUrl('https://user:pass@cdn.example.com/a.mp3').ok, false);
    assert.equal(isPermittedDirectMusicUrl('https://localhost/a.mp3').ok, false);
    assert.equal(isPermittedDirectMusicUrl('https://127.0.0.1/a.mp3').ok, false);
    assert.equal(isPermittedDirectMusicUrl('https://192.168.1.10/a.mp3').ok, false);
    assert.equal(isPermittedDirectMusicUrl('https://10.0.0.5/a.mp3').ok, false);
    assert.equal(isPermittedDirectMusicUrl('not-a-url').ok, false);
    assert.equal(isPermittedDirectMusicUrl('').ok, false);
  });

  it('strictly blocks YouTube and protected/subscription platforms', () => {
    const blocked = [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ',
      'https://music.youtube.com/watch?v=abc',
      'https://rr1---sn-abc.googlevideo.com/videoplayback',
      'https://open.spotify.com/track/123',
      'https://soundcloud.com/artist/song',
      'https://music.apple.com/us/album/test',
      'https://www.tiktok.com/@user/video/1',
    ];
    for (const url of blocked) {
      const check = isPermittedDirectMusicUrl(url);
      assert.equal(check.ok, false, `Expected blocked URL: ${url}`);
    }
    assert.equal(isBlockedProtectedMusicHost('m.youtube.com'), true);
    assert.equal(isBlockedProtectedMusicHost('api.audius.co'), false);
  });

  it('extracts readable track titles from URLs', () => {
    assert.equal(
      extractTrackTitleFromUrl('https://cdn.example.com/audio/my_cool-song%20mix.mp3'),
      'my cool song mix'
    );
  });

  it('formats durations accurately', () => {
    assert.equal(formatMusicDuration(0), '0:00');
    assert.equal(formatMusicDuration(65), '1:05');
    assert.equal(formatMusicDuration(3661), '1:01:01');
    assert.equal(formatMusicDuration(-10), '0:00');
    assert.equal(formatMusicDuration(Number.NaN), '0:00');
  });
});

describe('freeMusicService (Audius Open Music API)', () => {
  const validTrack: RawAudiusTrack = {
    id: 'abc123',
    title: 'Sunset Drive',
    duration: 215.4,
    genre: 'Electronic',
    license: 'Creative Commons',
    permalink: '/artist/sunset-drive',
    is_delete: false,
    is_available: true,
    is_streamable: true,
    is_stream_gated: false,
    stream_conditions: null,
    user: { name: 'DJ Test', handle: 'djtest' },
    artwork: {
      '150x150': 'https://img.example.com/150.jpg',
      '480x480': 'https://img.example.com/480.jpg',
    },
  };

  it('normalizes valid ungated streamable tracks and builds Audius stream URL', () => {
    const normalized = normalizeAudiusTrack(validTrack);
    assert.ok(normalized);
    assert.equal(normalized.id, 'audius:abc123');
    assert.equal(normalized.title, 'Sunset Drive');
    assert.equal(normalized.artist, 'DJ Test');
    assert.equal(normalized.durationSec, 215);
    assert.equal(normalized.artworkUrl, 'https://img.example.com/480.jpg');
    assert.equal(normalized.streamUrl, buildAudiusStreamUrl('abc123'));
    assert.equal(normalized.permalink, 'https://audius.co/artist/sunset-drive');
    assert.equal(normalized.source, 'audius');
  });

  it('filters out deleted, unavailable, non-streamable, or stream-gated tracks', () => {
    assert.equal(normalizeAudiusTrack({ ...validTrack, is_delete: true }), null);
    assert.equal(normalizeAudiusTrack({ ...validTrack, is_available: false }), null);
    assert.equal(normalizeAudiusTrack({ ...validTrack, is_streamable: false }), null);
    assert.equal(normalizeAudiusTrack({ ...validTrack, is_stream_gated: true }), null);
    assert.equal(
      normalizeAudiusTrack({ ...validTrack, stream_conditions: { usdc_purchase: { price: 100 } } }),
      null
    );
    assert.equal(normalizeAudiusTrack({ ...validTrack, id: '../bad/id' }), null);
  });

  it('drops non-HTTPS artwork URLs', () => {
    const normalized = normalizeAudiusTrack({
      ...validTrack,
      artwork: { '480x480': 'http://insecure.example.com/art.jpg' },
    });
    assert.ok(normalized);
    assert.equal(normalized.artworkUrl, undefined);
  });

  it('searchFreeMusic filters gated items and sends app_name=WAQAS_CHAT', async () => {
    let requestedUrl = '';
    const mockFetch: typeof fetch = async (input) => {
      requestedUrl = String(input);
      return new Response(
        JSON.stringify({
          data: [validTrack, { ...validTrack, id: 'gated1', is_stream_gated: true }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };
    const results = await searchFreeMusic('sunset', 10, mockFetch);
    assert.ok(requestedUrl.includes('app_name=WAQAS_CHAT'));
    assert.ok(requestedUrl.includes('query=sunset'));
    assert.ok(requestedUrl.includes('limit=10'));
    assert.equal(results.length, 1);
    assert.equal(results[0].id, 'audius:abc123');
  });

  it('fetchTrendingFreeMusic throws honest error on non-200 response', async () => {
    const mockFetch: typeof fetch = async () => new Response('down', { status: 503 });
    await assert.rejects(() => fetchTrendingFreeMusic(5, mockFetch), /HTTP 503/);
  });

  it('searchFreeMusic returns empty array for blank query without calling API', async () => {
    let called = false;
    const mockFetch: typeof fetch = async () => {
      called = true;
      return new Response('{}', { status: 200 });
    };
    const results = await searchFreeMusic('   ', 10, mockFetch);
    assert.equal(results.length, 0);
    assert.equal(called, false);
  });
});
