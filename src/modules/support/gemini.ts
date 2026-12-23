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

function models() {
  const list = [process.env.GEMINI_MODEL, 'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-2.5-flash'].filter(Boolean) as string[];
  return [...new Set(list)];
}

async function generate(model: string, key: string, contents: Content[]) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents,
      tools: [{ functionDeclarations: toolDeclarations }],
      generationConfig: { temperature: 0.2 },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  // 404: model id not available. 429/500/503: that model is rate-limited or overloaded right now.
  // In all these cases the next model in the list may still work.
  if ([404, 429, 500, 503].includes(res.status)) return { skip: res.status };
  if (!res.ok) throw new LlmUnavailable(`Gemini HTTP ${res.status}`);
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
  let modelList = models();
  let model = modelList[0];

  for (let round = 0; round < 6; round++) {
    let out = await generate(model, key, contents);
    const skipped: string[] = [];
    while ('skip' in out) {
      skipped.push(`${model}: HTTP ${out.skip}`);
      modelList = modelList.slice(1); // try the next model in the list
      if (!modelList.length) throw new LlmUnavailable(`no Gemini model answered (${skipped.join(', ')})`);
      model = modelList[0];
      out = await generate(model, key, contents);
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
