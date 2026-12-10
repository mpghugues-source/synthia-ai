import axios, { type AxiosError } from 'axios';
import { createHash } from 'crypto';
import type { RowDataPacket, ResultSetHeader } from 'mysql2';
import pool from '../db';
import { encrypt, decrypt } from '../social/accounts';
import type { JsonEngine } from '../groq';
import { checkCustomBaseUrl, customAgent } from './custom';

/**
 * Connections to other AIs with the user's OWN API key ("bring your own key"): Synthia calls the provider
 * on the user's behalf and the provider bills the user. Keys are encrypted at rest and never returned.
 *
 *  - Text (scripts, Viral Lab, titles): Claude (Anthropic), ChatGPT (OpenAI), Gemini (Google), Mistral, DeepSeek,
 *    Grok (xAI), Groq, and OpenRouter (one key, hundreds of models from every lab)
 *  - Video generation: Kling AI, Google Veo (Gemini API), Replicate (Kling, Veo, Hailuo, Luma, Wan, Seedance…)
 *  - Any other AI with an OpenAI-compatible API (Agnes, Together, Fireworks, a self-hosted model…): provider
 *    'custom', with the user's base URL (public https only, checked against SSRF at every connection)
 *  - Every other AI: through the MCP server (/api/mcp) or by importing the video it made
 *
 * "Multi-API": a user may add several keys per provider (up to MAX_KEYS_PER_PROVIDER), name them, pick the
 * default one; when a key is refused, out of credit or rate-limited, the next key is tried automatically.
 *
 * Sources checked 2026-11-19: Kling API docs (api-singapore.klingai.com, Bearer API key, POST /text-to-video/<model>,
 * GET /tasks?task_ids=), Gemini API Veo docs (predictLongRunning + operation polling). OpenAI's Sora/Videos API was
 * shut down on 2026-09-24, so ChatGPT is text-only here.
 */

export type Provider = 'anthropic' | 'openai' | 'gemini' | 'mistral' | 'deepseek' | 'xai' | 'groq' | 'openrouter'
  | 'kling' | 'replicate' | 'custom' | 'elevenlabs';
export const PROVIDERS: Provider[] = ['anthropic', 'openai', 'gemini', 'mistral', 'deepseek', 'xai', 'groq', 'openrouter', 'kling', 'replicate', 'custom', 'elevenlabs'];
/** Voice-over (text-to-speech) with the user's own keys: ElevenLabs (their voices and clones), OpenAI TTS (ChatGPT key). */
export const VOICE_PROVIDERS: Provider[] = ['elevenlabs', 'openai'];
export interface VoiceInfo { id: string; name: string }
export const OPENAI_VOICES: VoiceInfo[] = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse']
  .map((v) => ({ id: v, name: v[0].toUpperCase() + v.slice(1) }));
const ELEVEN_PREMADE: VoiceInfo[] = [['TX3LPaxmHKxFdv7VOQHJ', 'Liam'], ['21m00Tcm4TlvDq8ikWAM', 'Rachel'], ['pNInz6obpgDQGcFmaJgB', 'Adam'],
  ['EXAVITQu4vr4xnSDxMaL', 'Bella'], ['TxGEqnHWrfWFTfGW9XjX', 'Josh'], ['ErXwobaYiN019PkySvjV', 'Antoni']].map(([id, name]) => ({ id, name }));
export const TEXT_PROVIDERS: Provider[] = ['anthropic', 'openai', 'gemini', 'mistral', 'deepseek', 'xai', 'groq', 'openrouter', 'custom'];
export const VIDEO_PROVIDERS: Provider[] = ['kling', 'gemini', 'replicate'];

/** Providers speaking the OpenAI chat-completions protocol (models list at GET {base}/models). */
export const OAI_BASE: Partial<Record<Provider, string>> = {
  openai: 'https://api.openai.com/v1',
  mistral: 'https://api.mistral.ai/v1',
  deepseek: 'https://api.deepseek.com',
  xai: 'https://api.x.ai/v1',
  groq: 'https://api.groq.com/openai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

const REPLICATE = 'https://api.replicate.com/v1';
/** Popular video models on Replicate (any other "owner/model" slug can be typed in). */
export const REPLICATE_VIDEO_MODELS = [
  'kwaivgi/kling-v2.1', 'google/veo-3', 'google/veo-3-fast', 'minimax/hailuo-02', 'luma/ray-2-720p',
  'wan-video/wan-2.2-t2v-fast', 'bytedance/seedance-1-pro', 'pixverse/pixverse-v4.5',
];
export const isReplicateSlug = (s: string) => /^[a-z0-9][\w.-]{0,60}\/[\w.-]{1,80}$/i.test(s);

const KLING = 'https://api-singapore.klingai.com';
export const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
export const KLING_MODELS = ['kling-4.0', 'kling-2.5-turbo'];

export interface Connection {
  id: number; provider: Provider; label: string | null; baseUrl: string | null; key: string;
  textModel: string | null; videoModel: string | null; models: string[];
}
export interface PublicConnection {
  id: number; provider: Provider; label: string | null; baseUrl: string | null; keyHint: string | null; isDefault: boolean;
  textModel: string | null; videoModel: string | null; textModels: string[]; videoModels: string[]; voices: VoiceInfo[];
  connectedAt: string; lastUsedAt: string | null; lastError: string | null; failedAt: string | null;
}

interface Row extends RowDataPacket {
  id: number; provider: Provider; label: string | null; base_url: string | null; key_enc: string; key_hint: string | null;
  key_fp: string | null; is_default: number; text_model: string | null; video_model: string | null; models_json: string | null;
  created_at: Date; last_used_at: Date | null; last_error: string | null; failed_at: Date | null;
}

const parse = (s: string | null): string[] => { try { return s ? JSON.parse(s) : []; } catch { return []; } };

// ── Model discovery (each provider's own list, so new models appear without a code change) ──────────────

interface Discovered { text: string[]; video: string[]; voices?: VoiceInfo[] }

async function discover(provider: Provider, key: string, baseUrl?: string | null): Promise<Discovered> {
  if (provider === 'elevenlabs') {
    // the voices of the account (premade + the user's own clones); a bad key → 401
    const r = await axios.get('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': key }, timeout: 15_000, validateStatus: () => true });
    // a restricted key without "voices_read" is still valid for speech: keep it with the premade voices
    if (r.status === 401 && r.data?.detail?.status === 'missing_permissions') return { text: [], video: [], voices: ELEVEN_PREMADE };
    if (r.status >= 400) throw Object.assign(new Error('invalid_key'), { status: r.status === 401 || r.status === 403 ? 401 : r.status });
    const voices: VoiceInfo[] = (r.data?.voices ?? []).map((v: { voice_id: string; name?: string; category?: string }) =>
      ({ id: String(v.voice_id), name: `${v.name ?? v.voice_id}${v.category === 'cloned' ? ' ★' : ''}`.slice(0, 80) }));
    return { text: [], video: [], voices: voices.slice(0, 200) };
  }
  if (provider === 'custom') {
    // Many OpenAI-compatible APIs list their models; some don't (404): the user then types the model name.
    const r = await axios.get(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${key}` }, timeout: 15_000,
      httpsAgent: customAgent, maxRedirects: 0, validateStatus: () => true });
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error('invalid_key'), { status: 401 });
    if (r.status >= 500) throw new Error('provider_unreachable');
    const ids: string[] = r.status < 300 && Array.isArray(r.data?.data)
      ? r.data.data.map((m: { id?: unknown }) => m.id).filter((x: unknown): x is string => typeof x === 'string' && x.length <= 120)
      : [];
    return { text: ids.filter((id) => !/(embed|whisper|tts|moderation|rerank)/i.test(id)), video: [] };
  }
  if (provider === 'anthropic') {
    const r = await axios.get('https://api.anthropic.com/v1/models', {
      params: { limit: 100 }, headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, timeout: 15_000 });
    return { text: (r.data?.data ?? []).map((m: { id: string }) => m.id), video: [] };
  }
  if (OAI_BASE[provider]) {
    const r = await axios.get(`${OAI_BASE[provider]}/models`, { headers: { Authorization: `Bearer ${key}` }, timeout: 15_000 });
    let ids: string[] = (r.data?.data ?? []).map((m: { id: string }) => m.id);
    ids = ids.filter((id) => !/(audio|realtime|transcri|tts|whisper|image|embed|moderation|guard|dall-e|sora|ocr)/i.test(id));
    if (provider === 'openai') ids = ids.filter((id) => /^(gpt-|o\d|chatgpt)/.test(id) && !/(search|instruct)/.test(id)).sort().reverse();
    if (provider === 'openrouter') {
      // OpenRouter lists hundreds of models; check the key itself (the list is public)
      const k = await axios.get(`${OAI_BASE.openrouter}/key`, { headers: { Authorization: `Bearer ${key}` }, timeout: 15_000 });
      if (!k.data?.data) throw Object.assign(new Error('invalid_key'), { status: 401 });
    }
    return { text: ids, video: [] };
  }
  if (provider === 'replicate') {
    await axios.get(`${REPLICATE}/account`, { headers: { Authorization: `Bearer ${key}` }, timeout: 15_000 });
    return { text: [], video: REPLICATE_VIDEO_MODELS };
  }
  if (provider === 'gemini') {
    const r = await axios.get(`${GEMINI}/models`, { params: { pageSize: 200 }, headers: { 'x-goog-api-key': key }, timeout: 15_000 });
    const models: { name: string; supportedGenerationMethods?: string[] }[] = r.data?.models ?? [];
    const short = (n: string) => n.replace(/^models\//, '');
    return {
      text: models.filter((m) => m.supportedGenerationMethods?.includes('generateContent') && /gemini/.test(m.name)
        && !/(embedding|image|tts|audio|live)/.test(m.name)).map((m) => short(m.name)).reverse(),
      video: models.filter((m) => m.supportedGenerationMethods?.includes('predictLongRunning')).map((m) => short(m.name)).reverse(),
    };
  }
  // Kling has no model list: a status query with an unknown id is rejected with 401/403 only when the key is bad.
  const r = await axios.get(`${KLING}/tasks`, {
    params: { task_ids: 'synthia-key-check' }, headers: { Authorization: `Bearer ${key}` }, timeout: 15_000,
    validateStatus: () => true });
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error('invalid_key'), { status: 401 });
  return { text: [], video: KLING_MODELS };
}

/** Best default: the provider's strongest everyday model among those the key can use. */
function pickText(provider: Provider, list: string[]): string | null {
  const pref: Record<string, RegExp[]> = {
    anthropic: [/^claude-sonnet-5-5/, /^claude-sonnet/, /^claude-opus/, /^claude/],
    openai: [/^gpt-5(\.\d)?$/, /^gpt-5/, /^gpt-4\.1$/, /^gpt-4o$/, /^gpt/],
    gemini: [/^gemini-\d(\.\d)?-flash$/, /flash$/, /pro$/, /^gemini/],
    mistral: [/^mistral-large-latest$/, /^mistral-medium-latest$/, /^mistral-large/, /latest$/],
    deepseek: [/^deepseek-chat$/, /^deepseek/],
    xai: [/^grok-\d(\.\d)?$/, /^grok-\d/, /^grok/],
    groq: [/gpt-oss-120b/, /llama-3\.3-70b/, /70b/],
    openrouter: [/^anthropic\/claude-sonnet/, /^openai\/gpt-5/, /^google\/gemini/, /./],
  };
  for (const re of pref[provider] ?? []) { const hit = list.find((m) => re.test(m)); if (hit) return hit; }
  return list[0] ?? null;
}

// ── Storage (several keys per provider: "multi-API") ─────────────────────────

/** At most this many keys per provider and per user. */
export const MAX_KEYS_PER_PROVIDER = 10;

const fingerprint = (key: string) => createHash('sha256').update(key).digest('hex');
const cleanLabel = (s: unknown): string | null =>
  typeof s === 'string' && s.trim() ? s.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60) : null;

/** Default key first, then the oldest: the order in which keys are tried. */
const ORDER = 'ORDER BY is_default DESC, id ASC';

function toPublic(r: Row): PublicConnection {
  const m = JSON.parse(r.models_json ?? '{}') as { text?: string[]; video?: string[]; voices?: VoiceInfo[] };
  return {
    id: r.id, provider: r.provider, label: r.label, baseUrl: r.base_url, keyHint: r.key_hint, isDefault: Boolean(r.is_default),
    textModel: r.text_model, videoModel: r.video_model, textModels: m.text ?? [], videoModels: m.video ?? [],
    voices: r.provider === 'openai' ? OPENAI_VOICES : m.voices ?? [],
    connectedAt: new Date(r.created_at).toISOString(), lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
    lastError: r.last_error, failedAt: r.failed_at ? new Date(r.failed_at).toISOString() : null,
  };
}
function toConnection(r: Row): Connection {
  const m = JSON.parse(r.models_json ?? '{}') as { text?: string[]; video?: string[] };
  return { id: r.id, provider: r.provider, label: r.label, baseUrl: r.base_url, key: decrypt(r.key_enc), textModel: r.text_model, videoModel: r.video_model,
    models: [...(m.text ?? []), ...(m.video ?? [])] };
}

/** Make sure exactly one key of the provider is the default (the first one left, if the default was removed). */
async function ensureDefault(userId: number, provider: Provider): Promise<void> {
  const [rows] = await pool.query<Row[]>(`SELECT id, is_default FROM ai_connections WHERE user_id = ? AND provider = ? ${ORDER}`, [userId, provider]);
  if (!rows.length) return;
  const keep = rows[0].id;
  if (rows.filter((r) => r.is_default).length === 1 && rows[0].is_default) return;
  await pool.query('UPDATE ai_connections SET is_default = (id = ?) WHERE user_id = ? AND provider = ?', [keep, userId, provider]);
}

/**
 * Check the key with the provider, then store it encrypted as a NEW key of that provider (the same key added again
 * only refreshes its models and name). Throws 'invalid_key', 'provider_unreachable' or 'too_many_keys'.
 */
export interface SaveOptions { label?: unknown; baseUrl?: unknown; model?: unknown }

export async function saveConnection(userId: number, provider: Provider, key: string, opts: SaveOptions = {}): Promise<PublicConnection> {
  const clean = key.trim();
  const custom = provider === 'custom';
  if (clean.length < (custom ? 8 : 16) || clean.length > 400 || /\s/.test(clean)) throw new Error('invalid_key');
  // Custom API: a name and a public https base URL are required; the model may be typed when the API has no list.
  const baseUrl = custom ? await checkCustomBaseUrl(opts.baseUrl) : null;
  if (custom && !cleanLabel(opts.label)) throw new Error('label_required');
  const typedModel = typeof opts.model === 'string' && /^[\w./:@-]{1,120}$/.test(opts.model.trim()) ? opts.model.trim() : null;
  const [existing] = await pool.query<Row[]>('SELECT * FROM ai_connections WHERE user_id = ? AND provider = ?', [userId, provider]);
  const fp = fingerprint(custom ? `${baseUrl} ${clean}` : clean);
  const same = existing.find((r) => (r.key_fp ?? (() => {
    try { const k = decrypt(r.key_enc); return fingerprint(custom ? `${r.base_url} ${k}` : k); } catch { return ''; }
  })()) === fp);
  if (!same && existing.length >= MAX_KEYS_PER_PROVIDER) throw new Error('too_many_keys');
  let found: Discovered;
  try {
    found = await discover(provider, clean, baseUrl);
  } catch (e) {
    const m = (e as Error).message;
    if (m === 'forbidden_host') throw new Error('forbidden_host');
    const st = (e as AxiosError).response?.status ?? (e as { status?: number }).status;
    if (st === 400 || st === 401 || st === 403) throw new Error('invalid_key');
    throw new Error('provider_unreachable');
  }
  if (custom) {
    if (typedModel && !found.text.includes(typedModel)) found.text.unshift(typedModel);
    if (!found.text.length) throw new Error('model_required');
  }
  const textModel = custom && typedModel ? typedModel : pickText(provider, found.text);
  const videoModel = found.video[0] ?? null;
  const models = JSON.stringify({ text: found.text.slice(0, 80), video: found.video.slice(0, 20), voices: found.voices ?? [] });
  const name = cleanLabel(opts.label);
  let id: number;
  if (same) {
    id = same.id;
    const keepText = same.text_model && found.text.includes(same.text_model) ? same.text_model : textModel;
    const keepVideo = same.video_model && (found.video.includes(same.video_model) || provider === 'replicate') ? same.video_model : videoModel;
    await pool.query(
      `UPDATE ai_connections SET key_enc = ?, key_fp = ?, models_json = ?, label = COALESCE(?, label), last_error = NULL, failed_at = NULL,
         text_model = ?, video_model = ? WHERE id = ?`,
      [encrypt(clean), fp, models, name, keepText, keepVideo, id]);
  } else {
    const [res] = await pool.query<ResultSetHeader>(
      `INSERT INTO ai_connections (user_id, provider, label, base_url, key_enc, key_hint, key_fp, is_default, text_model, video_model, models_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId, provider, name, baseUrl, encrypt(clean), clean.slice(-4), fp, existing.length ? 0 : 1, textModel, videoModel, models]);
    id = res.insertId;
  }
  await ensureDefault(userId, provider);
  return (await listConnections(userId)).find((c) => c.id === id)!;
}

async function ownRow(userId: number, ref: ConnectionRef): Promise<Row | null> {
  const [rows] = typeof ref === 'number'
    ? await pool.query<Row[]>('SELECT * FROM ai_connections WHERE user_id = ? AND id = ?', [userId, ref])
    : await pool.query<Row[]>(`SELECT * FROM ai_connections WHERE user_id = ? AND provider = ? ${ORDER} LIMIT 1`, [userId, ref]);
  return rows[0] ?? null;
}

/** A key is designated by its id, or by its provider (= the provider's default key). */
export type ConnectionRef = number | Provider;

export async function setModels(userId: number, ref: ConnectionRef, textModel?: string, videoModel?: string): Promise<void> {
  const r = await ownRow(userId, ref);
  if (!r) throw new Error('not_connected');
  const m = JSON.parse(r.models_json ?? '{}') as { text?: string[]; video?: string[] };
  const t = textModel && (m.text?.includes(textModel) || (r.provider === 'custom' && /^[\w./:@-]{1,120}$/.test(textModel)))
    ? textModel : r.text_model;
  const v = videoModel && (m.video?.includes(videoModel) || (r.provider === 'replicate' && isReplicateSlug(videoModel)))
    ? videoModel : r.video_model;
  await pool.query('UPDATE ai_connections SET text_model = ?, video_model = ? WHERE id = ?', [t, v, r.id]);
}

/** Rename a key and/or make it the default key of its provider. */
export async function updateConnection(userId: number, id: number, p: { label?: unknown; makeDefault?: boolean }): Promise<void> {
  const r = await ownRow(userId, id);
  if (!r) throw new Error('not_connected');
  if (p.label !== undefined) await pool.query('UPDATE ai_connections SET label = ? WHERE id = ?', [cleanLabel(p.label), r.id]);
  if (p.makeDefault) {
    await pool.query('UPDATE ai_connections SET is_default = (id = ?) WHERE user_id = ? AND provider = ?', [r.id, userId, r.provider]);
  }
}

export async function listConnections(userId: number): Promise<PublicConnection[]> {
  const [rows] = await pool.query<Row[]>(`SELECT * FROM ai_connections WHERE user_id = ? ORDER BY provider, is_default DESC, id ASC`, [userId]);
  return rows.map(toPublic);
}

/** The key to use for a provider: its default key (or a given key of the user). */
export async function getConnection(userId: number, ref: ConnectionRef): Promise<Connection | null> {
  const r = await ownRow(userId, ref);
  return r ? toConnection(r) : null;
}

/** Every key of a provider, in the order they are tried: `first` (if given), then the default, then the others. */
export async function getConnections(userId: number, provider: Provider, first?: number): Promise<Connection[]> {
  const [rows] = await pool.query<Row[]>(`SELECT * FROM ai_connections WHERE user_id = ? AND provider = ? ${ORDER}`, [userId, provider]);
  const sorted = first ? [...rows.filter((r) => r.id === first), ...rows.filter((r) => r.id !== first)] : rows;
  const out: Connection[] = [];
  for (const r of sorted) { try { out.push(toConnection(r)); } catch { /* undecryptable key: skip */ } }
  return out;
}

/** Remove one key (id) or every key of a provider. */
export async function deleteConnection(userId: number, ref: ConnectionRef): Promise<void> {
  if (typeof ref === 'number') {
    const r = await ownRow(userId, ref);
    if (!r) return;
    await pool.query('DELETE FROM ai_connections WHERE id = ?', [r.id]);
    await ensureDefault(userId, r.provider);
  } else {
    await pool.query('DELETE FROM ai_connections WHERE user_id = ? AND provider = ?', [userId, ref]);
  }
}

const touch = (connectionId: number) =>
  void pool.query('UPDATE ai_connections SET last_used_at = NOW(), last_error = NULL, failed_at = NULL WHERE id = ?', [connectionId]).catch(() => {});
const markFailed = (connectionId: number, error: string) =>
  void pool.query('UPDATE ai_connections SET last_error = ?, failed_at = NOW() WHERE id = ?', [error.slice(0, 200), connectionId]).catch(() => {});

/**
 * Errors after which the NEXT key of the same provider is tried: key refused, no credit, rate limit,
 * provider overloaded or unreachable. A bad prompt (400) is not retried with another key.
 */
export function shouldFailover(e: unknown): boolean {
  const msg = (e as Error)?.message ?? '';
  if (msg === 'invalid_key') return true;
  const st = (e as AxiosError)?.response?.status ?? Number(/\b(\d{3})\b/.exec(msg)?.[1] ?? 0);
  if ([401, 402, 403, 408, 429, 500, 502, 503, 504, 529].includes(st)) return true;
  if (/quota|credit|balance|insufficient|rate.?limit|overloaded/i.test(msg)) return true;
  const code = (e as { code?: string })?.code;
  return ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(code ?? '');
}

/**
 * Run `fn` with each key of the provider in turn until one works ("multi-API" failover).
 * The key that worked is marked used; the ones that failed keep their error for the Connections page.
 */
export async function withFailover<T>(userId: number, provider: Provider, first: number | undefined,
  fn: (c: Connection) => Promise<T>): Promise<{ value: T; connection: Connection }> {
  const conns = await getConnections(userId, provider, first);
  if (!conns.length) throw new Error('not_connected');
  let last: unknown;
  for (const c of conns) {
    try {
      const value = await fn(c);
      touch(c.id);
      return { value, connection: c };
    } catch (e) {
      if ((e as { skip?: boolean }).skip) continue;
      last = e;
      const st = (e as AxiosError)?.response?.status;
      markFailed(c.id, `${st ? `${st} ` : ''}${(e as Error)?.message ?? 'error'}`);
      if (!shouldFailover(e)) throw e;
    }
  }
  throw last ?? new Error('not_connected');
}

// ── Text: one JSON call, same contract as the Groq helpers ───────────────────

function jsonFrom(text: string): Record<string, unknown> {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const a = t.indexOf('{'); const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { /* ignore */ } }
  return {};
}

async function textJson(c: Connection, system: string, user: string, maxTokens: number): Promise<Record<string, unknown>> {
  const sys = `${system} Reply with one valid JSON object only.`;
  const max = Math.min(Math.max(maxTokens, 600) + 1000, 8000);
  if (c.provider === 'anthropic') {
    const r = await axios.post('https://api.anthropic.com/v1/messages', {
      model: c.textModel, max_tokens: max, system: sys, messages: [{ role: 'user', content: user }],
    }, { headers: { 'x-api-key': c.key, 'anthropic-version': '2023-06-01' }, timeout: 90_000 });
    return jsonFrom((r.data?.content ?? []).filter((b: { type: string }) => b.type === 'text').map((b: { text: string }) => b.text).join(''));
  }
  const base = c.provider === 'custom' ? c.baseUrl : OAI_BASE[c.provider];
  if (base) {
    const body: Record<string, unknown> = {
      model: c.textModel, messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      response_format: { type: 'json_object' },
    };
    body[c.provider === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = max;
    const headers: Record<string, string> = { Authorization: `Bearer ${c.key}` };
    if (c.provider === 'openrouter') { headers['HTTP-Referer'] = 'https://synthia.ikelyane.com'; headers['X-Title'] = 'Synthia AI'; }
    const extra = c.provider === 'custom' ? { httpsAgent: customAgent, maxRedirects: 0, maxContentLength: 5_000_000 } : {};
    let r = await axios.post(`${base}/chat/completions`, body, { headers, timeout: 90_000, validateStatus: () => true, ...extra });
    if (r.status === 400 || r.status === 422) {  // some models refuse response_format: retry without it
      delete body.response_format;
      r = await axios.post(`${base}/chat/completions`, body, { headers, timeout: 90_000, validateStatus: () => true, ...extra });
    }
    if (r.status >= 400) throw new Error(`${c.provider} ${r.status}`);
    return jsonFrom(r.data?.choices?.[0]?.message?.content ?? '{}');
  }
  if (c.provider === 'gemini') {
    const r = await axios.post(`${GEMINI}/models/${encodeURIComponent(c.textModel ?? '')}:generateContent`, {
      systemInstruction: { parts: [{ text: sys }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { responseMimeType: 'application/json', maxOutputTokens: max },
    }, { headers: { 'x-goog-api-key': c.key }, timeout: 90_000 });
    const parts: { text?: string }[] = r.data?.candidates?.[0]?.content?.parts ?? [];
    return jsonFrom(parts.map((p) => p.text ?? '').join(''));
  }
  throw new Error('not_a_text_provider');
}

/**
 * Text engine for a request: null keeps Synthia's built-in model (Groq). Throws 'not_connected' when the user
 * picked an engine they have not connected.
 */
/** Engine strings: "openai" (default key of the provider) or "openai:12" (key #12 first). */
export function parseEngine(engine: unknown): { provider: Provider; id?: number } | null {
  if (typeof engine !== 'string') return null;
  const m = /^([a-z]+)(?::(\d{1,10}))?$/.exec(engine.trim());
  if (!m || !TEXT_PROVIDERS.includes(m[1] as Provider)) return null;
  return { provider: m[1] as Provider, id: m[2] ? Number(m[2]) : undefined };
}

/**
 * Text engine for a request: null keeps Synthia's built-in model (Groq). Throws 'not_connected' when the user
 * picked an engine they have not connected. With several keys, a refused / out-of-credit / rate-limited key
 * hands over to the next one (for a custom API: only keys of the same API, since other APIs are other AIs).
 */
export async function textEngineFor(userId: number, engine: unknown): Promise<JsonEngine | null> {
  const e = parseEngine(engine);
  if (!e) return null;
  if (e.provider === 'custom' && !e.id) throw new Error('not_connected');
  const first = e.id ? await getConnection(userId, e.id) : await getConnection(userId, e.provider);
  if (!first || first.provider !== e.provider || !first.textModel) throw new Error('not_connected');
  return async (system, user, maxTokens) => {
    const { value } = await withFailover(userId, e.provider, first.id, (c) => {
      if (e.provider === 'custom' && c.baseUrl !== first.baseUrl) return Promise.reject(Object.assign(new Error('other_api'), { skip: true }));
      return textJson(c.textModel ? c : { ...c, textModel: first.textModel }, system, user, maxTokens);
    });
    return value;
  };
}

// ── Video generation ─────────────────────────────────────────────────────────

export interface VideoRequest {
  prompt: string; aspect: '9:16' | '16:9' | '1:1'; duration: number; model?: string;
  /** Image → video: first frame as a data URI (JPEG, already downscaled). Replicate models only. */
  imageDataUri?: string;
}

/** Image input names used by Replicate video models, most specific first. */
const IMAGE_FIELDS = ['start_image', 'first_frame_image', 'image', 'input_image', 'image_url', 'first_frame', 'start_frame'];

/** Read the model's input schema on Replicate and return the name of its starting-image field (null: text only). */
async function replicateImageField(key: string, model: string): Promise<string | null> {
  const r = await axios.get(`${REPLICATE}/models/${model}`, { headers: { Authorization: `Bearer ${key}` }, timeout: 20_000, validateStatus: () => true });
  if (r.status === 401 || r.status === 403) throw new Error('invalid_key');
  const props = r.data?.latest_version?.openapi_schema?.components?.schemas?.Input?.properties ?? {};
  return IMAGE_FIELDS.find((f) => f in props) ?? null;
}
export type VideoPoll = { state: 'running' } | { state: 'failed'; error: string } | { state: 'done'; url: string; headers?: Record<string, string> };

export function videoModelFor(c: Connection, asked?: string): string | null {
  if (asked && (c.models.includes(asked) || (c.provider === 'replicate' && isReplicateSlug(asked)))) return asked;
  return c.videoModel;
}

/** Start a generation; returns the provider's task/operation id. */
export async function startVideo(c: Connection, req: VideoRequest): Promise<{ externalId: string; model: string }> {
  const model = videoModelFor(c, req.model);
  if (!model) throw new Error('no_video_model');
  if (req.imageDataUri && c.provider !== 'replicate') throw new Error('image_needs_replicate');
  if (c.provider === 'kling') {
    const turbo = model === 'kling-2.5-turbo';
    const duration = turbo ? (req.duration > 7 ? 10 : 5) : Math.min(30, Math.max(3, Math.round(req.duration)));
    const aspect = turbo && !['16:9', '9:16', '1:1'].includes(req.aspect) ? '9:16' : req.aspect;
    const r = await axios.post(`${KLING}/text-to-video/${model}`, {
      prompt: req.prompt.slice(0, turbo ? 2500 : 11000),
      settings: { duration, resolution: '1080p', aspect_ratio: aspect },
      options: { watermark_info: { enabled: false } },
    }, { headers: { Authorization: `Bearer ${c.key}` }, timeout: 30_000, validateStatus: () => true });
    if (r.status === 401 || r.status === 403) throw new Error('invalid_key');
    if (r.data?.code !== 0 || !r.data?.data?.id) throw new Error(`kling: ${String(r.data?.message ?? r.status).slice(0, 200)}`);
    return { externalId: r.data.data.id, model };
  }
  if (c.provider === 'gemini') {
    const r = await axios.post(`${GEMINI}/models/${encodeURIComponent(model)}:predictLongRunning`, {
      instances: [{ prompt: req.prompt.slice(0, 4000) }],
      parameters: { aspectRatio: req.aspect === '16:9' ? '16:9' : '9:16' },
    }, { headers: { 'x-goog-api-key': c.key }, timeout: 30_000, validateStatus: () => true });
    if (r.status === 401 || r.status === 403) throw new Error('invalid_key');
    if (r.status >= 400 || !r.data?.name) throw new Error(`gemini: ${String(r.data?.error?.message ?? r.status).slice(0, 200)}`);
    return { externalId: r.data.name, model };
  }
  if (c.provider === 'replicate') {
    const input: Record<string, unknown> = { prompt: req.prompt.slice(0, 4000), aspect_ratio: req.aspect };
    if (req.imageDataUri) {
      const field = await replicateImageField(c.key, model);
      if (!field) throw new Error('model_without_image_input');
      input[field] = req.imageDataUri;
      delete input.aspect_ratio;                    // image models take the frame of the picture
    }
    const r = await axios.post(`${REPLICATE}/models/${model}/predictions`, { input },
      { headers: { Authorization: `Bearer ${c.key}` }, timeout: 30_000, validateStatus: () => true });
    if (r.status === 401 || r.status === 403) throw new Error('invalid_key');
    if (r.status >= 400 || !r.data?.id) throw new Error(`replicate: ${String(r.data?.detail ?? r.status).slice(0, 200)}`);
    return { externalId: r.data.id, model };
  }
  throw new Error('not_a_video_provider');
}

export async function pollVideo(c: Connection, externalId: string): Promise<VideoPoll> {
  if (c.provider === 'kling') {
    const r = await axios.get(`${KLING}/tasks`, { params: { task_ids: externalId }, headers: { Authorization: `Bearer ${c.key}` }, timeout: 20_000 });
    const t = r.data?.data?.[0];
    if (!t || t.status === 'submitted' || t.status === 'processing') return { state: 'running' };
    if (t.status === 'failed') return { state: 'failed', error: String(t.message ?? 'kling failed').slice(0, 300) };
    const v = (t.outputs ?? []).find((o: { type: string; url?: string }) => o.type === 'video' && o.url);
    return v ? { state: 'done', url: v.url } : { state: 'failed', error: 'no video in result' };
  }
  if (c.provider === 'gemini') {
    if (!/^[\w./-]+$/.test(externalId)) return { state: 'failed', error: 'bad operation id' };
    const r = await axios.get(`${GEMINI}/${externalId}`, { headers: { 'x-goog-api-key': c.key }, timeout: 20_000 });
    if (!r.data?.done) return { state: 'running' };
    if (r.data.error) return { state: 'failed', error: String(r.data.error.message ?? 'veo failed').slice(0, 300) };
    const uri = r.data.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
    return uri ? { state: 'done', url: uri, headers: { 'x-goog-api-key': c.key } } : { state: 'failed', error: 'no video (blocked by safety filters?)' };
  }
  if (c.provider === 'replicate') {
    if (!/^[\w-]+$/.test(externalId)) return { state: 'failed', error: 'bad prediction id' };
    const r = await axios.get(`${REPLICATE}/predictions/${externalId}`, { headers: { Authorization: `Bearer ${c.key}` }, timeout: 20_000 });
    const st = r.data?.status;
    if (st === 'starting' || st === 'processing') return { state: 'running' };
    if (st !== 'succeeded') return { state: 'failed', error: String(r.data?.error ?? st ?? 'replicate failed').slice(0, 300) };
    const out = r.data.output;
    const url = typeof out === 'string' ? out : Array.isArray(out) ? out.find((x: unknown) => typeof x === 'string') : out?.video ?? out?.url;
    return typeof url === 'string' ? { state: 'done', url } : { state: 'failed', error: 'no video in result' };
  }
  return { state: 'failed', error: 'unsupported' };
}

export { touch as markUsed };
