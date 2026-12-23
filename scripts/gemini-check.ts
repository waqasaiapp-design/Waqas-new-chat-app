// Usage: railway-env tsx scripts/gemini-check.ts   (never prints the key)
import { GoogleGenAI } from '@google/genai';
import { loadAiProviderConfig } from '../server/waqasAiService';

const key = (process.env.GEMINI_API_KEY || '').trim();
if (!key) { console.error('GEMINI_API_KEY is not set'); process.exit(2); }
const ai = new GoogleGenAI({
  apiKey: key,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});
const cfg = loadAiProviderConfig();
const names = new Set<string>();
try {
  for await (const m of await ai.models.list()) names.add((m.name || '').replace('models/', ''));
  console.log(`key accepted; ${names.size} models visible`);
} catch (e) { console.error('models.list failed:', (e as Error).message.slice(0, 300)); process.exit(1); }
for (const [label, model] of Object.entries({
  text: cfg.textModel,
  image: cfg.imageModel,
  video: cfg.videoModel,
  transcribe: cfg.transcribeModel,
  tts: cfg.ttsModel,
})) {
  console.log(label, model, names.has(model) ? 'listed' : 'NOT listed');
}
try {
  const r = await ai.interactions.create({ model: cfg.textModel, input: 'Reply with the single word: pong', store: false });
  console.log('text generation OK:', (r.output_text || '').trim().slice(0, 40));
} catch (e) { console.error('text generation failed:', (e as Error).message.slice(0, 400)); process.exit(1); }
