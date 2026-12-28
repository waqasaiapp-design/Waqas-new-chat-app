// Startup configuration, one fresh process per case because the module reads env at import.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

function load(env: Record<string, string>) {
  const out = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `const m = await import('./server/cloudinaryMedia.ts');
       const c = m.cloudinary.config();
       console.log(JSON.stringify([m.CLOUDINARY_CONFIG_REASON, c.cloud_name, c.api_secret]));`,
    ],
    { env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8' }
  );
  return JSON.parse(out.trim().split('\n').pop()!);
}

const separate = { CLOUDINARY_CLOUD_NAME: 'democloud', CLOUDINARY_API_KEY: '1' };
const url = 'cloudinary://1:abc@democloud';

test('a URL pasted as the API secret, then nested in CLOUDINARY_URL, still configures', () => {
  assert.deepEqual(
    load({ ...separate, CLOUDINARY_API_SECRET: url, CLOUDINARY_URL: `cloudinary://1:${url}@democloud` }),
    ['configured_vars', 'democloud', 'abc']
  );
});

test('a broken CLOUDINARY_URL with nothing else disables storage without crashing', () => {
  assert.equal(load({ CLOUDINARY_URL: `cloudinary://1:${url}@democloud` })[0], 'invalid_url');
});

test('a valid CLOUDINARY_URL still wins', () => {
  assert.deepEqual(load({ CLOUDINARY_URL: url }), ['configured_url', 'democloud', 'abc']);
});
