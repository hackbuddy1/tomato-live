import type { AuthUser } from '../../lib/auth.js';
import { runTool, toolDeclarations } from './tools.js';

// Minimal Gemini function-calling loop over the REST API (no SDK needed):
//   1. send the question + tool declarations
//   2. if the model asks for tool calls, run them on real data and send the results back
//   3. repeat until the model answers in text (at most 6 rounds)
// The model's own reply is appended unchanged each round, which also returns Gemini 3's
// "thought signatures" inside their original parts, as the API requires.

const SYSTEM = `You are Tomato's delivery support assistant.
Rules:
- Answer only from tool results. Call get_order_status before saying anything about an order.
- Never guess or invent a status, rider, time, distance or reason. If data is missing or a tool returns an error, say you do not have that information.
- When you mention the order's status, write its exact code in capital letters once, like "Status: PICKED_UP". Do not write any other status code in capitals unless it appears in the order's timeline.
- For "why is it late", use get_delay_analysis and explain the reason in plain words.
- Reply in 2 to 4 short, friendly sentences. No markdown.`;

type Part = { text?: string; thought?: boolean; functionCall?: { id?: string; name: string; args?: Record<string, unknown> } };
type Content = { role: string; parts: Part[] };

export class LlmUnavailable extends Error {}

// Which models to try, in order. Model ids change often (old ones get retired), so we ask
// Google which models this key can use right now (ListModels), cache that for an hour, and
// prefer the fast Flash-Lite models, then Flash. A fixed list is only the backup.
const FALLBACK_MODELS = ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
let cached: { at: number; list: string[] } | null = null;

const version = (id: string) => Number(id.match(/gemini-(\d+(?:\.\d+)?)/)?.[1] ?? 0);

export function rankModels(ids: string[]) {
  const usable = ids.filter((id) => /flash/.test(id) && !/(image|tts|audio|live|embedding|thinking|exp)/.test(id));
  const score = (id: string) =>
    (id.includes('preview') ? 0 : 1000) + // stable before preview
    (id.includes('lite') ? 100 : 0) + // fast models first
    version(id); // newest first
  return usable.sort((a, b) => score(b) - score(a));
}

async function models(key: string) {
  if (!cached || Date.now() - cached.at > 3600_000) {
    let list: string[] = [];
    try {
      const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
        headers: { 'x-goog-api-key': key },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const json = (await res.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[] };
        list = rankModels(
          (json.models ?? [])
            .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
            .map((m) => m.name.replace(/^models\//, '')),
        );
      }
    } catch {
      /* fall back to the fixed list */
    }
    // A failed lookup uses the fixed list but asks Google again after 5 minutes instead of an hour.
    cached = list.length ? { at: Date.now(), list } : { at: Date.now() - 3300_000, list: FALLBACK_MODELS };
  }
  const preferred = process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL] : [];
  return [...new Set([...preferred, ...cached.list])].slice(0, 4); // at most 4 tries per question
}

// Support questions are simple lookups, so ask for little "thinking": it cuts latency a lot.
// Gemini 3 models take thinkingLevel; Gemini 2.5 models take thinkingBudget (0 = off).
function thinkingFor(model: string) {
  if (model.startsWith('gemini-3')) return { thinkingConfig: { thinkingLevel: 'low' } };
  if (model.startsWith('gemini-2.5-flash')) return { thinkingConfig: { thinkingBudget: 0 } };
  return {};
}

async function generate(model: string, key: string, contents: Content[], timeoutMs: number) {
  let res: Response;
  try {
    res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents,
        tools: [{ functionDeclarations: toolDeclarations }],
        generationConfig: { temperature: 0.2, ...thinkingFor(model) },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    // Timeout or network error: let the caller try the next model.
    return { skip: (e as Error).name === 'TimeoutError' ? 'timeout' : 'network error' };
  }
  // Any error status (model missing, overloaded, rate-limited, or rejecting an option) means
  // this model can't answer right now; the next model in the list may.
  if (!res.ok) return { skip: `HTTP ${res.status}` };
  const json = (await res.json()) as { candidates?: { content?: Content }[] };
  const content = json.candidates?.[0]?.content;
  if (!content?.parts) throw new LlmUnavailable('Gemini returned no content');
  return { content };
}

export async function askGemini(question: string, orderId: string | null, user: AuthUser) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new LlmUnavailable('GEMINI_API_KEY is not set');

  const toolsUsed: string[] = [];
  const contents: Content[] = [
    { role: 'user', parts: [{ text: `Order in question: ${orderId ?? 'not specified'}\nCustomer question: ${question}` }] },
  ];
  let modelList = await models(key);
  let model = modelList[0];
  const deadline = Date.now() + 30_000; // never keep a customer waiting more than ~30 s
  const skipped: string[] = [];
  const left = () => deadline - Date.now();

  for (let round = 0; round < 6; round++) {
    if (left() < 2000) throw new LlmUnavailable(`out of time (${skipped.join(', ') || 'slow responses'})`);
    let out = await generate(model, key, contents, Math.min(15_000, left()));
    while ('skip' in out) {
      skipped.push(`${model}: ${out.skip}`);
      modelList = modelList.slice(1); // try the next model in the list
      if (!modelList.length || left() < 2000) {
        throw new LlmUnavailable(`no Gemini model answered (${skipped.join(', ')})`);
      }
      model = modelList[0];
      out = await generate(model, key, contents, Math.min(15_000, left()));
    }
    const parts = out.content.parts;
    const calls = parts.filter((p) => p.functionCall);
    if (calls.length) {
      contents.push(out.content);
      const responses = await Promise.all(
        calls.map(async (p) => {
          const fc = p.functionCall!;
          toolsUsed.push(fc.name);
          const result = await runTool(fc.name, fc.args ?? {}, user);
          return { functionResponse: { ...(fc.id ? { id: fc.id } : {}), name: fc.name, response: { result } } };
        }),
      );
      contents.push({ role: 'user', parts: responses as unknown as Part[] });
      continue;
    }
    const text = parts
      .filter((p) => p.text && !p.thought)
      .map((p) => p.text)
      .join(' ')
      .trim();
    if (!text) throw new LlmUnavailable('Gemini returned an empty answer');
    return { text, toolsUsed, model };
  }
  throw new LlmUnavailable('Too many tool rounds');
}
