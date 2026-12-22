import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MagicHourApiError,
  MagicHourService,
  estimateMagicHourImageCredits,
  estimateMagicHourVideoCredits,
  extensionFromMimeType,
  isSafePublicHttpsUrl,
  mapAspectRatioForMagicHour,
  mapDurationToSeconds,
} from '../server/magicHourService.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function withEnvKey<T>(keyValue: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.MAGIC_HOUR_API_KEY;
  if (keyValue === undefined) delete process.env.MAGIC_HOUR_API_KEY;
  else process.env.MAGIC_HOUR_API_KEY = keyValue;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.MAGIC_HOUR_API_KEY;
    else process.env.MAGIC_HOUR_API_KEY = prev;
  }
}

test('Magic Hour helper mappings normalize aspect ratio, duration, and extensions', () => {
  assert.equal(mapAspectRatioForMagicHour('16:9'), '16:9');
  assert.equal(mapAspectRatioForMagicHour('4:3'), '16:9');
  assert.equal(mapAspectRatioForMagicHour('9:16'), '9:16');
  assert.equal(mapAspectRatioForMagicHour('3:4'), '9:16');
  assert.equal(mapAspectRatioForMagicHour('1:1'), '1:1');
  assert.equal(mapAspectRatioForMagicHour('unknown'), '1:1');

  assert.equal(mapDurationToSeconds('5s'), 5);
  assert.equal(mapDurationToSeconds('1s'), 3);
  assert.equal(mapDurationToSeconds('25s'), 10);
  assert.equal(mapDurationToSeconds(undefined), 5);

  assert.equal(extensionFromMimeType('image/jpeg'), 'jpg');
  assert.equal(extensionFromMimeType('image/webp'), 'webp');
  assert.equal(extensionFromMimeType('image/png'), 'png');

  assert.equal(estimateMagicHourImageCredits('640px'), 5);
  assert.equal(estimateMagicHourImageCredits('1024px'), 15);
  assert.equal(estimateMagicHourImageCredits('2k'), 30);

  assert.equal(estimateMagicHourVideoCredits('4s', '480p'), 96);
  assert.equal(estimateMagicHourVideoCredits('5s', '480p'), 120);
  assert.equal(estimateMagicHourVideoCredits('5s', '720p'), 240);
  assert.equal(estimateMagicHourVideoCredits('5s', '1080p'), 360);
});

test('isSafePublicHttpsUrl blocks non-HTTPS, localhost, and private IP addresses', () => {
  assert.equal(isSafePublicHttpsUrl('https://cdn.magichour.ai/out/img.png'), true);
  assert.equal(isSafePublicHttpsUrl('http://cdn.magichour.ai/out/img.png'), false);
  assert.equal(isSafePublicHttpsUrl('https://localhost/secret'), false);
  assert.equal(isSafePublicHttpsUrl('https://127.0.0.1/secret'), false);
  assert.equal(isSafePublicHttpsUrl('https://169.254.169.254/latest/meta-data'), false);
  assert.equal(isSafePublicHttpsUrl('https://10.0.0.5/internal'), false);
  assert.equal(isSafePublicHttpsUrl('https://192.168.1.1/admin'), false);
  assert.equal(isSafePublicHttpsUrl('not-a-url'), false);
});

test('MagicHourService fails cleanly when MAGIC_HOUR_API_KEY is missing', async () => {
  await withEnvKey(undefined, async () => {
    const svc = new MagicHourService({
      fetchFn: async () => {
        throw new Error('fetch should not be called');
      },
    });
    await assert.rejects(
      () => svc.getAccountInfo(),
      (err: unknown) =>
        err instanceof MagicHourApiError && err.status === 503 && err.code === 'api_key_invalid'
    );
  });
});

test('MagicHourService parses account credits and classifies 401/402/429 errors', async () => {
  await withEnvKey('mh_test_dummy_key', async () => {
    const okSvc = new MagicHourService({
      fetchFn: async (url, init) => {
        assert.equal(url, 'https://api.magichour.ai/v1/account');
        const headers = new Headers(init?.headers);
        assert.equal(headers.get('Authorization'), 'Bearer mh_test_dummy_key');
        return jsonResponse({ credits: 420, plan: 'creator' });
      },
    });
    const acct = await okSvc.getAccountInfo();
    assert.equal(acct.credits, 420);
    assert.equal(acct.rawPlan, 'creator');

    const unauthSvc = new MagicHourService({
      fetchFn: async () => jsonResponse({ message: 'Invalid token' }, 401),
    });
    await assert.rejects(
      () => unauthSvc.getAccountInfo(),
      (err: unknown) => err instanceof MagicHourApiError && err.code === 'api_key_invalid' && err.status === 503
    );

    const noCreditsSvc = new MagicHourService({
      fetchFn: async () => jsonResponse({ message: 'Not enough credits' }, 402),
    });
    await assert.rejects(
      () => noCreditsSvc.createImageProject({ prompt: 'a mountain sunrise' }),
      (err: unknown) => err instanceof MagicHourApiError && err.code === 'insufficient_credits' && err.status === 402
    );

    const rateSvc = new MagicHourService({
      fetchFn: async () => jsonResponse({ message: 'Too many requests' }, 429),
    });
    await assert.rejects(
      () => rateSvc.getAccountInfo(),
      (err: unknown) => err instanceof MagicHourApiError && err.code === 'quota_exceeded' && err.status === 429
    );
  });
});

test('MagicHourService uploads reference images without forwarding Bearer token to pre-signed PUT URL', async () => {
  await withEnvKey('mh_test_dummy_key', async () => {
    const calls: Array<{ url: string; method: string; hasAuth: boolean }> = [];
    const svc = new MagicHourService({
      fetchFn: async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(url),
          method: String(init?.method || 'GET'),
          hasAuth: headers.has('Authorization'),
        });
        if (String(url).endsWith('/v1/files/upload-urls')) {
          return jsonResponse({
            items: [
              {
                upload_url: 'https://storage.example.com/presigned/ref.jpg?sig=abc',
                file_path: 'api-assets/id/ref.jpg',
              },
            ],
          });
        }
        return new Response(null, { status: 200 });
      },
    });

    const path = await svc.uploadReferenceImage({
      buffer: Buffer.from([1, 2, 3, 4]),
      mimeType: 'image/jpeg',
    });

    assert.equal(path, 'api-assets/id/ref.jpg');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].hasAuth, true);
    assert.equal(calls[1].method, 'PUT');
    assert.equal(calls[1].hasAuth, false);
  });
});

test('MagicHourService creates and polls image and video projects with official v1 payloads', async () => {
  await withEnvKey('mh_test_dummy_key', async () => {
    const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
    let pollCount = 0;
    const svc = new MagicHourService({
      fetchFn: async (url, init) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        requests.push({ url: String(url), body });

        if (String(url).endsWith('/v1/ai-image-generator')) {
          return jsonResponse({ id: 'img_1', status: 'queued' });
        }
        if (String(url).endsWith('/v1/image-projects/img_1')) {
          pollCount += 1;
          if (pollCount === 1) return jsonResponse({ id: 'img_1', status: 'rendering' });
          return jsonResponse({
            id: 'img_1',
            status: 'complete',
            downloads: [{ url: 'https://cdn.magichour.ai/img_1.png' }],
          });
        }
        if (String(url).endsWith('/v1/text-to-video')) {
          return jsonResponse({ id: 'vid_1', status: 'queued' });
        }
        if (String(url).endsWith('/v1/image-to-video')) {
          return jsonResponse({ id: 'vid_2', status: 'queued' });
        }
        if (String(url).endsWith('/v1/video-projects/vid_1')) {
          return jsonResponse({
            id: 'vid_1',
            status: 'complete',
            downloads: [{ url: 'https://cdn.magichour.ai/vid_1.mp4' }],
          });
        }
        return jsonResponse({ ok: true });
      },
    });

    const imgJob = await svc.createImageProject({ prompt: 'لاہور بادشاہی مسجد', aspectRatio: '16:9' });
    assert.equal(imgJob.id, 'img_1');
    const imgReqBody = requests[0].body!;
    assert.equal(imgReqBody.model, 'z-image-turbo');
    assert.equal(imgReqBody.resolution, '640px');
    assert.equal(imgReqBody.aspect_ratio, '16:9');
    assert.equal((imgReqBody.style as { prompt: string }).prompt, 'لاہور بادشاہی مسجد');

    const imgDone = await svc.waitForImageProject('img_1', { intervalMs: 1, timeoutMs: 2000 });
    assert.equal(imgDone.status, 'complete');
    assert.equal(imgDone.downloads[0].url, 'https://cdn.magichour.ai/img_1.png');

    const t2v = await svc.createTextToVideoProject({ prompt: 'ocean sunset', duration: '6s', aspectRatio: '9:16' });
    assert.equal(t2v.id, 'vid_1');
    const t2vBody = requests.find((r) => r.url.endsWith('/v1/text-to-video'))!.body!;
    assert.equal(t2vBody.model, 'ltx-2.5');
    assert.equal(t2vBody.resolution, '480p');
    assert.equal(t2vBody.end_seconds, 6);
    assert.equal(t2vBody.aspect_ratio, '9:16');
    assert.equal(t2vBody.audio, false);

    const i2v = await svc.createImageToVideoProject({
      prompt: 'gentle breeze',
      imageFilePath: 'api-assets/id/ref.jpg',
      duration: '5s',
    });
    assert.equal(i2v.id, 'vid_2');
    const i2vBody = requests.find((r) => r.url.endsWith('/v1/image-to-video'))!.body!;
    assert.equal((i2vBody.assets as { image_file_path: string }).image_file_path, 'api-assets/id/ref.jpg');

    const vidDone = await svc.waitForVideoProject('vid_1', { intervalMs: 1, timeoutMs: 2000 });
    assert.equal(vidDone.downloads[0].url, 'https://cdn.magichour.ai/vid_1.mp4');
  });
});

test('MagicHourService downloadOutputBuffer rejects unsafe URLs and oversized payloads', async () => {
  await withEnvKey('mh_test_dummy_key', async () => {
    const svc = new MagicHourService({
      fetchFn: async () =>
        new Response(Buffer.alloc(1024), {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Content-Length': '1024' },
        }),
    });

    await assert.rejects(
      () => svc.downloadOutputBuffer('http://127.0.0.1/file.png', 2048),
      (err: unknown) => err instanceof MagicHourApiError && err.status === 502
    );

    await assert.rejects(
      () => svc.downloadOutputBuffer('https://cdn.magichour.ai/large.png', 512),
      (err: unknown) => err instanceof MagicHourApiError && err.status === 413
    );

    const ok = await svc.downloadOutputBuffer('https://cdn.magichour.ai/small.png', 2048);
    assert.equal(ok.buffer.length, 1024);
    assert.equal(ok.mimeType, 'image/png');
  });
});

test('WaqasAiService enforces strict selectedProvider routing without silent fallback', async () => {
  const os = await import('node:os');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { WaqasAiMediaStore } = await import('../server/waqasAiMediaStore.ts');
  const { WaqasAiService } = await import('../server/waqasAiService.ts');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waqas-provider-test-'));
  try {
    const store = new WaqasAiMediaStore(tmpDir, 'test-hmac-secret-1234567890abcdef');
    const service = new WaqasAiService(tmpDir, store);

    // Magic Hour selected for text chat -> must reject with provider_mismatch
    await assert.rejects(
      () =>
        service.streamChat({
          ownerUid: 'u1',
          history: [],
          prompt: 'Hello',
          attachments: [],
          selectedProvider: 'magic-hour',
          onDelta: () => undefined,
        }),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === 'provider_mismatch' &&
        (err as { status?: number }).status === 400
    );

    // Groq selected for image generation -> must reject with provider_mismatch
    await assert.rejects(
      () =>
        service.generateOrEditImage({
          ownerUid: 'u1',
          conversationId: 'c1',
          prompt: 'a sunset',
          selectedProvider: 'groq',
        }),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === 'provider_mismatch' &&
        (err as { status?: number }).status === 400
    );

    // Groq selected for video generation -> must reject with provider_mismatch
    assert.throws(
      () =>
        service.submitVideoJob({
          ownerUid: 'u1',
          conversationId: 'c1',
          messageId: 'm1',
          prompt: 'ocean waves',
          selectedProvider: 'groq',
        }),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === 'provider_mismatch' &&
        (err as { status?: number }).status === 400
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
