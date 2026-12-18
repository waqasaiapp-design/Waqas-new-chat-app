// Backblaze B2 connectivity and upload self-test.
//   npx tsx scripts/b2-check.ts
// Reads B2_* from the environment (Railway: `railway run npx tsx scripts/b2-check.ts`). Prints only PASS/FAIL
// lines, never credentials. Writes a few small temporary objects under waqas-chat/_selftest/ and deletes them.
import crypto from 'crypto';
import 'dotenv/config';
import * as b2 from '../server/b2Storage';

let failed = 0;
const step = async (name: string, fn: () => Promise<string | void>) => {
  try {
    const note = await fn();
    console.log(`PASS  ${name}${note ? ` - ${note}` : ''}`);
  } catch (e) {
    failed += 1;
    const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
    console.log(`FAIL  ${name} - ${err.name || 'Error'} (HTTP ${err.$metadata?.httpStatusCode ?? 'n/a'}): ${b2.describeB2Error(e)}`);
  }
};

async function main() {
  console.log('Variables (names only):');
  for (const k of b2.B2_REQUIRED_VARS) console.log(`  ${k}: ${(process.env[k] || '').trim() ? 'set' : 'MISSING'}`);
  for (const p of b2.B2_DIAGNOSIS.problems) console.log(`  PROBLEM: ${p}`);
  if (!b2.B2_CONFIGURED) {
    console.log('B2 is not fully configured; skipping network tests.');
    process.exit(2);
  }
  const base = `${b2.B2_ROOT_PREFIX}/_selftest/${crypto.randomUUID()}`;
  await step('bucket reachable with these credentials', () => b2.checkBucketReachable());
  await step('small upload, read back, delete', async () => {
    const body = crypto.randomBytes(2048);
    await b2.putObject(`${base}/small.bin`, body, 'application/octet-stream');
    const back = await b2.getObjectBuffer(`${base}/small.bin`);
    if (!back || !back.equals(body)) throw new Error('content mismatch');
    await b2.deleteObject(`${base}/small.bin`);
  });
  await step('resumable multipart upload (3 parts, resume via ListParts)', async () => {
    const key = `${base}/multi.bin`;
    const part = b2.B2_MIN_PART_BYTES;
    const data = crypto.randomBytes(part * 2 + 1234);
    const plan = b2.planParts(data.length, part);
    const uploadId = await b2.startMultipart(key, 'application/octet-stream', 'multi.bin');
    await b2.uploadPart(key, uploadId, 1, data.subarray(0, part));
    const sofar = await b2.listUploadedParts(key, uploadId);
    if (sofar.length !== 1 || sofar[0].size !== part) throw new Error('ListParts did not report the uploaded part');
    await b2.uploadPart(key, uploadId, 2, data.subarray(part, part * 2));
    await b2.uploadPart(key, uploadId, 3, data.subarray(part * 2));
    const parts = await b2.listUploadedParts(key, uploadId);
    if (parts.length !== plan.totalParts) throw new Error(`expected ${plan.totalParts} parts, got ${parts.length}`);
    await b2.finishMultipart(key, uploadId, parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })));
    const head = await b2.headObject(key);
    if (head?.size !== data.length) throw new Error('final size mismatch');
    const url = await b2.signedDownloadUrl(key, { expiresInSec: 60 });
    const res = await fetch(url, { headers: { Range: 'bytes=0-15' } });
    if (res.status !== 206 || !Buffer.from(await res.arrayBuffer()).equals(data.subarray(0, 16))) throw new Error('signed range download failed');
    await b2.copyObject(key, `${base}/copy.bin`);
    if ((await b2.headObject(`${base}/copy.bin`))?.size !== data.length) throw new Error('server-side copy failed');
    return `${(data.length / 1048576).toFixed(1)} MB, signed Range download ok`;
  });
  await step('abort of an unfinished upload', async () => {
    const key = `${base}/abort.bin`;
    const id = await b2.startMultipart(key, 'application/octet-stream', 'abort.bin');
    await b2.abortMultipart(key, id);
  });
  await step('clean up test objects', async () => {
    const n = await b2.deletePrefix(`${base}/`);
    return `${n} object(s) removed`;
  });
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll B2 checks passed.');
  process.exit(failed ? 1 : 0);
}
void main();
