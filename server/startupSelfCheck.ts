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
    await record('uploadDownload', async () => {
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      );
      fs.mkdirSync(TMP_UPLOADS_DIR, { recursive: true });
      const file = path.join(TMP_UPLOADS_DIR, `self-check-${process.pid}.png`);
      fs.writeFileSync(file, png);
      try {
        const asset = await pushFileToCloudinary(file, {
          uid: 'self-check',
          purpose: 'chat',
          mime: 'image/png',
          originalName: 'self-check.png',
          size: png.length,
        });
        try {
          const res = await fetch(asset.mediaUrl, { signal: AbortSignal.timeout(15_000) });
          return res.ok && (await res.arrayBuffer()).byteLength > 0;
        } finally {
          if (asset.mediaPublicId) await cloudinary.uploader.destroy(asset.mediaPublicId);
        }
      } finally {
        fs.rmSync(file, { force: true });
      }
    });
  }
}
