import axios from 'axios';
import { withFailover, getConnection, parseEngine, OAI_BASE, GEMINI, type Connection, type Provider } from '../ai/providers';
import { customAgent } from '../ai/custom';

/**
 * One step of a tool-using conversation, with Synthia's own model (Groq) or with the creator's own key:
 * Claude (Anthropic Messages API, native tool use), Gemini (its OpenAI-compatible endpoint) and every
 * OpenAI-compatible API (ChatGPT, Mistral, DeepSeek, Grok, Groq, OpenRouter, custom).
 * Messages are stored in a neutral format so a conversation can change AI along the way.
 */

export interface ToolCall { id: string; name: string; args: Record<string, unknown>; extra?: unknown }
export type ChatMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; calls?: ToolCall[]; raw?: { provider: 'anthropic'; content: unknown[] } }
  | { role: 'tool'; callId: string; name: string; content: string; isError?: boolean };
export interface ToolSpec { name: string; description: string; parameters: Record<string, unknown> }
export interface StepResult { text: string; calls: ToolCall[]; raw?: { provider: 'anthropic'; content: unknown[] } }

const MAX_OUT = 4000;
const TIMEOUT = 120_000;

/** Tool-call ids must suit every provider (Anthropic: ^[a-zA-Z0-9_-]+$). */
export const safeId = (id: unknown) => (typeof id === 'string' && id ? id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) : `call_${Math.random().toString(36).slice(2, 12)}`);

function parseArgs(s: unknown): Record<string, unknown> {
  if (s && typeof s === 'object') return s as Record<string, unknown>;
  try { const v = JSON.parse(String(s ?? '{}')); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

// ── OpenAI chat-completions protocol ─────────────────────────────────────────

function toOpenAI(system: string, msgs: ChatMessage[]) {
  const out: Record<string, unknown>[] = [{ role: 'system', content: system }];
  for (const m of msgs) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'assistant') {
      const msg: Record<string, unknown> = { role: 'assistant', content: m.content || (m.calls?.length ? null : '') };
      if (m.calls?.length) {
        msg.tool_calls = m.calls.map((c) => ({
          id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
          ...(c.extra ? { extra_content: c.extra } : {}),
        }));
      }
      out.push(msg);
    } else out.push({ role: 'tool', tool_call_id: m.callId, content: m.content });
  }
  return out;
}

async function openAIStep(base: string, key: string, model: string, provider: string, system: string, msgs: ChatMessage[], tools: ToolSpec[],
  extra: Record<string, unknown> = {}, custom = false): Promise<StepResult> {
  const body: Record<string, unknown> = {
    model, messages: toOpenAI(system, msgs), tool_choice: 'auto',
    tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
    ...extra,
  };
  body[provider === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = model.includes('gpt-oss') ? MAX_OUT + 2000 : MAX_OUT;
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  if (provider === 'openrouter') { headers['HTTP-Referer'] = 'https://synthia.ikelyane.com'; headers['X-Title'] = 'Synthia AI'; }
  const opts = custom ? { httpsAgent: customAgent, maxRedirects: 0, maxContentLength: 5_000_000 } : {};
  const r = await axios.post(`${base}/chat/completions`, body, { headers, timeout: TIMEOUT, validateStatus: () => true, ...opts });
  if (r.status >= 400) {
    const detail = String(r.data?.error?.message ?? r.data?.message ?? '').slice(0, 200);
    throw Object.assign(new Error(`${provider} ${r.status}${detail ? `: ${detail}` : ''}`), { response: { status: r.status } });
  }
  const msg = r.data?.choices?.[0]?.message ?? {};
  const calls: ToolCall[] = (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])
    .filter((c: { function?: { name?: unknown } }) => typeof c?.function?.name === 'string')
    .map((c: { id?: string; function: { name: string; arguments?: unknown }; extra_content?: unknown }) => ({
      id: safeId(c.id), name: c.function.name, args: parseArgs(c.function.arguments),
      ...(c.extra_content ? { extra: c.extra_content } : {}),
    }));
  return { text: typeof msg.content === 'string' ? msg.content.trim() : '', calls };
}

// ── Anthropic Messages API ───────────────────────────────────────────────────

function toAnthropic(msgs: ChatMessage[]) {
  const out: { role: 'user' | 'assistant'; content: unknown }[] = [];
  const pushUser = (block: Record<string, unknown>) => {
    const last = out[out.length - 1];
    if (last?.role === 'user' && Array.isArray(last.content)) (last.content as unknown[]).push(block);
    else out.push({ role: 'user', content: [block] });
  };
  for (const m of msgs) {
    if (m.role === 'user') pushUser({ type: 'text', text: m.content || '…' });
    else if (m.role === 'tool') pushUser({ type: 'tool_result', tool_use_id: m.callId, content: m.content, ...(m.isError ? { is_error: true } : {}) });
    else if (m.raw?.provider === 'anthropic') out.push({ role: 'assistant', content: m.raw.content });  // thinking blocks replayed unchanged
    else {
      const blocks: unknown[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const c of m.calls ?? []) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} });
      out.push({ role: 'assistant', content: blocks.length ? blocks : [{ type: 'text', text: '…' }] });
    }
  }
  return out;
}

async function anthropicStep(c: Connection, system: string, msgs: ChatMessage[], tools: ToolSpec[]): Promise<StepResult> {
  const r = await axios.post('https://api.anthropic.com/v1/messages', {
    model: c.textModel, max_tokens: 16000, system, messages: toAnthropic(msgs),
    tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
  }, { headers: { 'x-api-key': c.key, 'anthropic-version': '2023-06-01' }, timeout: TIMEOUT, validateStatus: () => true });
  if (r.status >= 400) {
    const detail = String(r.data?.error?.message ?? '').slice(0, 200);
    throw Object.assign(new Error(`anthropic ${r.status}${detail ? `: ${detail}` : ''}`), { response: { status: r.status } });
  }
  const content: { type: string; text?: string; id?: string; name?: string; input?: unknown }[] = r.data?.content ?? [];
  if (r.data?.stop_reason === 'refusal') {
    return { text: 'Claude a refusé cette demande. / Claude declined this request.', calls: [] };
  }
  const text = content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('').trim();
  const calls = content.filter((b) => b.type === 'tool_use' && typeof b.name === 'string')
    .map((b) => ({ id: String(b.id), name: b.name as string, args: parseArgs(b.input) }));
  return { text, calls, raw: { provider: 'anthropic', content } };
}

// ── Engine selection ─────────────────────────────────────────────────────────

const SYNTHIA_MODEL = process.env.ASSISTANT_MODEL || process.env.GROQ_MODEL || 'openai/gpt-oss-120b';

function stepWith(c: Connection, system: string, msgs: ChatMessage[], tools: ToolSpec[]): Promise<StepResult> {
  if (c.provider === 'anthropic') return anthropicStep(c, system, msgs, tools);
  if (c.provider === 'gemini') return openAIStep(`${GEMINI}/openai`, c.key, c.textModel ?? '', 'gemini', system, msgs, tools);
  if (c.provider === 'custom') return openAIStep(c.baseUrl ?? '', c.key, c.textModel ?? '', 'custom', system, msgs, tools, {}, true);
  const base = OAI_BASE[c.provider];
  if (!base) return Promise.reject(new Error('not_a_text_provider'));
  return openAIStep(base, c.key, c.textModel ?? '', c.provider, system, msgs, tools);
}

/** Label shown in the UI for an engine string. */
export async function engineLabel(userId: number, engine: string): Promise<string> {
  const e = parseEngine(engine);
  if (!e) return 'Synthia';
  const c = e.id ? await getConnection(userId, e.id) : await getConnection(userId, e.provider as Provider);
  return c ? `${c.label || c.provider} · ${c.textModel ?? ''}` : 'Synthia';
}

/**
 * Run one model call. engine: "synthia" (built-in), "openai" (default key, failover to the next ones) or "openai:12".
 * Throws 'not_connected' when the engine is not one of the creator's keys.
 */
export async function chatStep(userId: number, engine: string, system: string, msgs: ChatMessage[], tools: ToolSpec[]): Promise<StepResult> {
  const e = parseEngine(engine);
  if (!e) {
    const key = process.env.GROQ_API_KEY;
    if (!key) throw new Error('ai_not_configured');
    return openAIStep(OAI_BASE.groq!, key, SYNTHIA_MODEL, 'groq', system, msgs, tools,
      SYNTHIA_MODEL.includes('gpt-oss') ? { reasoning_effort: 'low' } : {});
  }
  if (e.provider === 'custom' && !e.id) throw new Error('not_connected');
  const first = e.id ? await getConnection(userId, e.id) : await getConnection(userId, e.provider);
  if (!first || first.provider !== e.provider || !first.textModel) throw new Error('not_connected');
  const { value } = await withFailover(userId, e.provider, first.id, (c) => {
    if (e.provider === 'custom' && c.baseUrl !== first.baseUrl) return Promise.reject(Object.assign(new Error('other_api'), { skip: true }));
    return stepWith(c.textModel ? c : { ...c, textModel: first.textModel }, system, msgs, tools);
  });
  return value;
}
