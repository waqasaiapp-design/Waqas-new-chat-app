/**
 * One-time production check of the configured providers, run after startup.
 * Results are PASS/FAIL strings only (no keys, balances or reply text) in logs and /api/health.
 * Never spends Magic Hour credits: it only reads the account.
 */
import fs from 'fs';
import path from 'path';
import {
  cloudinary,
  CLOUDINARY_ENABLED,
  describeCloudinaryError,
  pushFileToCloudinary,
  TMP_UPLOADS_DIR,
} from './cloudinaryMedia';
import { isMagicHourConfigured, MagicHourService } from './magicHourService';
import type { AiHistoryTurn, WaqasAiService } from './waqasAiService';

const results: Record<string, string> = {};

export function getSelfCheckResults(): Record<string, string> {
  return { ...results };
}

async function record(name: string, check: () => Promise<boolean | string>): Promise<void> {
  results[name] = 'running';
  try {
    const out = await check();
    results[name] = out === true ? 'PASS' : out === false ? 'FAIL' : out;
  } catch (err) {
    const msg = err instanceof Error ? err.message : describeCloudinaryError(err);
    results[name] = `FAIL: ${msg.slice(0, 160)}`;
  }
  console.info(`[self-check] ${name}: ${results[name]}`);
}

export async function runStartupSelfCheck(ai: WaqasAiService): Promise<void> {
  const groqKey = (process.env.GROQ_API_KEY || '').trim();
  if (!groqKey) {
    results.groqKey = 'missing';
  } else {
    await record('groqKey', async () => {
      const res = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${groqKey}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return `FAIL: HTTP ${res.status}`;
      const body = (await res.json()) as { data?: Array<{ id: string }> };
      const model = ai.getConfig().groqModel;
      return body.data?.some((m) => m.id === model) ? true : `FAIL: model ${model} not available`;
    });

    const ask = async (prompt: string, history: AiHistoryTurn[] = []) => {
      const reply = await ai.streamChat({
        ownerUid: 'self-check',
        history,
        prompt,
        attachments: [],
        selectedProvider: 'groq',
        signal: AbortSignal.timeout(30_000),
        onDelta: () => undefined,
      });
      return reply.fullText;
    };
    await record('groqEnglish', async () => /paris/i.test(await ask('What is the capital of France? One word.')));
    await record('groqUrdu', async () => /[\u0600-\u06FF]/.test(await ask('پاکستان کا دارالحکومت کیا ہے؟ مختصر جواب دیں۔')));
    await record('groqRomanUrduWithHistory', async () =>
      /bilal/i.test(
        await ask('Mera naam kya hai? Roman Urdu mein jawab dein.', [
          { role: 'user', text: 'Mera naam Bilal hai.' },
          { role: 'assistant', text: 'Aap se mil kar khushi hui, Bilal.' },
        ])
      )
    );
  }

  if (!isMagicHourConfigured()) {
    results.magicHourKey = 'missing';
  } else {
    await record('magicHourKey', async () => {
      await new MagicHourService().getAccountInfo(AbortSignal.timeout(15_000));
      return true;
    });
  }

  if (CLOUDINARY_ENABLED) {
    await runMediaSelfCheck();
  }
}

/** Upload, download and delete one tiny file per media type through the same code the app uses. */
export async function runMediaSelfCheck(): Promise<void> {
  for (const sample of mediaSamples()) {
    await record(`media_${sample.name}`, async () => {
      fs.mkdirSync(TMP_UPLOADS_DIR, { recursive: true });
      const file = path.join(TMP_UPLOADS_DIR, `self-check-${process.pid}-${sample.filename}`);
      fs.writeFileSync(file, sample.data);
      try {
        const asset = await pushFileToCloudinary(file, {
          uid: 'self-check',
          purpose: sample.purpose,
          mime: sample.mime,
          originalName: sample.filename,
          size: sample.data.length,
        });
        try {
          const res = await fetch(asset.mediaUrl, { signal: AbortSignal.timeout(15_000) });
          if (!res.ok) return `FAIL: download HTTP ${res.status}`;
          return (await res.arrayBuffer()).byteLength > 0;
        } finally {
          if (asset.mediaPublicId) {
            await cloudinary.uploader.destroy(asset.mediaPublicId, {
              resource_type: asset.mediaResourceType,
              invalidate: true,
            });
          }
        }
      } finally {
        fs.rmSync(file, { force: true });
      }
    });
  }
}

function mediaSamples(): Array<{
  name: string;
  filename: string;
  mime: string;
  purpose: 'avatar' | 'chat';
  data: Buffer;
}> {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );
  // 0.1 s of silent 8 kHz 8-bit mono WAV
  const wav = Buffer.alloc(44 + 800, 128);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + 800, 4);
  wav.write('WAVEfmt ', 8);
  [16, 0x00010001, 8000, 8000, 0x00080001].forEach((v, i) => wav.writeUInt32LE(v, 16 + i * 4));
  wav.write('data', 36);
  wav.writeUInt32LE(800, 40);
  const pdf = Buffer.from(
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
      '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 72 72]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'
  );
  return [
    { name: 'image', filename: 'check.png', mime: 'image/png', purpose: 'chat', data: png },
    { name: 'avatar', filename: 'avatar.png', mime: 'image/png', purpose: 'avatar', data: png },
    { name: 'audio', filename: 'check.wav', mime: 'audio/wav', purpose: 'chat', data: wav },
    { name: 'video', filename: 'check.mp4', mime: 'video/mp4', purpose: 'chat', data: Buffer.from(TINY_MP4, 'base64') },
    { name: 'document', filename: 'check.txt', mime: 'text/plain', purpose: 'chat', data: Buffer.from('WAQAS CHAT self-check') },
    { name: 'pdf', filename: 'check.pdf', mime: 'application/pdf', purpose: 'chat', data: pdf },
  ];
}

// 1 s, 64x64 H.264 clip
const TINY_MP4 =
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAN1bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAqB0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAABAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAQAAABAAAAAAIYbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAKABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABw21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAYNzdGJsAAAAv3N0c2QAAAAAAAAAAQAAAK9hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAQABIAAAASAAAAAAAAAABFExhdmM2My4xLjEwMiBsaWJ4MjY0AAAAAAAAAAAAAAAAGP//AAAANWF2Y0MBZAAK/+EAGGdkAAqs2UQmwEQAAAMABAAAAwAoPEiWWAEABmjr48siwP34+AAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAAYAAAAAAAAAAAYc3R0cwAAAAAAAAABAAAABQAACAAAAAAUc3RzcwAAAAAAAAABAAAAAQAAADhjdHRzAAAAAAAAAAUAAAABAAAQAAAAAAEAACgAAAAAAQAAEAAAAAABAAAAAAAAAAEAAAgAAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAFAAAAAQAAAChzdHN6AAAAAAAAAAAAAAAFAAACzgAAAA4AAAAMAAAADAAAAAwAAAAUc3RjbwAAAAAAAAABAAADpQAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZmNjMuMS4xMDIAAAAIZnJlZQAAAwhtZGF0AAACnwYF//+b3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMTMgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0yIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MyBiX3B5cmFtaWQ9MiBiX2FkYXB0PTEgYl9iaWFzPTAgZGlyZWN0PTEgd2VpZ2h0Yj0xIG9wZW5fZ29wPTAgd2VpZ2h0cD0yIGtleWludD0yNTAga2V5aW50X21pbj01IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAJ2WIhAAS//7oyfzLKy/j1DY3BgQydpxzCPR0j/rkHZkvIIcFZB4uJwAAAApBmiRsQ//+qZ00AAAACEGeQniCHwLHAAAACAGeYXRD/wTEAAAACAGeY2pD/wTF';
