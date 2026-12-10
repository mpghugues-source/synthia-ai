import type { RowDataPacket } from 'mysql2';
import { v4 as uuidv4 } from 'uuid';
import pool from '../db';
import type { SessionUser } from '../session';
import { AGENT_TOOLS } from '../mcp';
import { AgentError } from '../agent-api';
import { getBrandKit } from '../projects';
import { connectedPlatforms } from '../publish';
import { listConnections } from '../ai/providers';
import { APP_URL } from '../social/accounts';
import { chatStep, engineLabel, type ChatMessage, type ToolCall, type ToolSpec } from './chat';

/**
 * Synthia's built-in assistant (in the spirit of Claude Code): the creator asks in plain words, the AI plans and
 * uses Synthia's own tools (the same ones as the MCP server). Anything that spends quota, money on the creator's
 * key or posts something waits for the creator's "Allow" in the chat. Conversations are kept in studio_drafts
 * (mode 'assistant') and appear in the sidebar's "Recent" list.
 */

export interface Conversation {
  id: string | null; title: string | null; engine: string; messages: ChatMessage[];
  /** tool calls waiting for the creator's decision */
  pending: ToolCall[];
}

export type AssistantEvent =
  | { type: 'conversation'; id: string; title: string | null }
  | { type: 'assistant'; text: string; calls: { id: string; name: string; args: Record<string, unknown> }[] }
  | { type: 'tool_start'; id: string; name: string }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; result: unknown }
  | { type: 'confirm'; calls: { id: string; name: string; title: string; args: Record<string, unknown> }[] }
  | { type: 'error'; error: string }
  | { type: 'done' };

const MAX_STEPS = 10;               // model calls per turn
const MAX_TOOL_TEXT = 6000;         // characters of a tool result shown to the model
const CONTEXT_MESSAGES = 60;        // messages sent to the model
const MAX_STORED = 160;
const MAX_STATE = 190_000;

const TOOL_SPECS: ToolSpec[] = AGENT_TOOLS.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema }));
const toolByName = (n: string) => AGENT_TOOLS.find((t) => t.name === n);
export const toolTitle = (n: string) => toolByName(n)?.title ?? n;

// ── Storage ──────────────────────────────────────────────────────────────────

interface Row extends RowDataPacket { id: string; title: string | null; mode: string; state_json: string }

export async function loadConversation(userId: number, id: string): Promise<Conversation | null> {
  const [rows] = await pool.query<Row[]>("SELECT id, title, mode, state_json FROM studio_drafts WHERE id = ? AND user_id = ? AND mode = 'assistant'", [id, userId]);
  const r = rows[0];
  if (!r) return null;
  try {
    const s = JSON.parse(r.state_json);
    return { id: r.id, title: r.title, engine: typeof s.engine === 'string' ? s.engine : 'synthia',
      messages: Array.isArray(s.messages) ? s.messages : [], pending: Array.isArray(s.pending) ? s.pending : [] };
  } catch { return { id: r.id, title: r.title, engine: 'synthia', messages: [], pending: [] }; }
}

export async function saveConversation(userId: number, c: Conversation): Promise<string> {
  let messages = c.messages.slice(-MAX_STORED);
  let json = JSON.stringify({ engine: c.engine, messages, pending: c.pending });
  while (json.length > MAX_STATE && messages.length > 4) {
    messages = startAtUser(messages.slice(Math.ceil(messages.length / 4)));
    json = JSON.stringify({ engine: c.engine, messages, pending: c.pending });
  }
  c.messages = messages;
  const title = (c.title ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 255) || null;
  if (c.id) {
    await pool.query("UPDATE studio_drafts SET title = ?, state_json = ? WHERE id = ? AND user_id = ? AND mode = 'assistant'", [title, json, c.id, userId]);
    return c.id;
  }
  c.id = uuidv4();
  await pool.query("INSERT INTO studio_drafts (id, user_id, title, mode, state_json) VALUES (?, ?, ?, 'assistant', ?)", [c.id, userId, title, json]);
  return c.id;
}

export async function deleteConversation(userId: number, id: string): Promise<boolean> {
  const [res] = await pool.query("DELETE FROM studio_drafts WHERE id = ? AND user_id = ? AND mode = 'assistant'", [id, userId]);
  return (res as { affectedRows: number }).affectedRows > 0;
}

/** A history must start with a user message (no orphan tool result). */
function startAtUser(msgs: ChatMessage[]): ChatMessage[] {
  const i = msgs.findIndex((m) => m.role === 'user');
  return i < 0 ? [] : msgs.slice(i);
}

// ── Prompt ───────────────────────────────────────────────────────────────────

async function systemPrompt(u: SessionUser, lang: string): Promise<string> {
  const [brand, social, ai] = await Promise.all([
    getBrandKit(u.id).catch(() => null), connectedPlatforms(u.id).catch(() => ({})), listConnections(u.id).catch(() => []),
  ]);
  const networks = Object.entries(social).filter(([, v]) => v).map(([k]) => k);
  const keys = ai.map((c) => `${c.provider}:${c.id}${c.label ? ` (${c.label})` : ''}`);
  return `You are the Synthia assistant, built into Synthia AI, a studio that makes and publishes short videos.
You work for the creator like a capable producer: understand the goal, make a short plan, then do the work with your tools
(write scripts, make narrated videos, camera moves, AI videos with their own keys, thumbnails and titles, viral copy, publication).
Rules:
- Reply in the creator's language (interface language: ${lang === 'en' ? 'English' : 'French'}). Be brief and concrete; use short lists.
- Use the tools instead of describing what the creator could do. Chain them when it helps (e.g. write_script, then create_narrated_video).
- Before create_narrated_video, show the script you will use in one message, unless the creator gave the exact text.
- Videos render in the background: give the video id and say it will appear in the Library (${APP_URL}/${lang}/dashboard/library); call get_video when the creator asks for news. Never wait in a loop.
- Some tools need the creator's permission: the app asks them for you, so just call the tool; if they refuse, do not insist.
- A video can only be published after the creator has watched and approved it in the Library: an AI can never approve.
- Never invent ids, links, results or statistics: use what the tools return. If a tool fails, explain simply and propose the next step.
- Spelling, grammar and pronunciation are checked automatically before every voice, and a single misheard word holds the video back.
  So in every script you pass to create_narrated_video: no emojis, no stage directions, and write numbers, units, symbols and
  abbreviations in full words as they are spoken (e.g. "dix-huit degrés", not "18°C"; "pour cent", not "%"). Rewrite a script from write_script this way if needed.
- If a video failed its quality check, read the error from get_video, explain it simply and offer a corrected script.
- You only act while the creator is talking to you: never promise to notify them or to keep working later; tell them to ask you for news instead.
Context: creator ${u.name ?? u.email}; brand tone: ${brand?.tone || 'not set'}; default language: ${brand?.defaultLang ?? lang};
networks connected for publication: ${networks.join(', ') || 'none (connect them at ' + APP_URL + '/' + lang + '/dashboard/accounts)'};
the creator's own AI keys: ${keys.join(', ') || 'none'}. Today: ${new Date().toISOString().slice(0, 10)}.`;
}

// ── Turn ─────────────────────────────────────────────────────────────────────

/** Keep tool output small for the model (quality reports are long and useless here). */
function slim(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(slim);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (k !== 'qaReport' && k !== 'libraryUrl') o[k] = slim(x);
    return o;
  }
  return v;
}

async function runTool(u: SessionUser, call: ToolCall, emit: (e: AssistantEvent) => void): Promise<ChatMessage> {
  const tool = toolByName(call.name);
  emit({ type: 'tool_start', id: call.id, name: call.name });
  if (!tool) {
    emit({ type: 'tool_result', id: call.id, name: call.name, ok: false, result: 'unknown tool' });
    return { role: 'tool', callId: call.id, name: call.name, content: `Unknown tool ${call.name}`, isError: true };
  }
  try {
    const out = slim(await tool.run(u, call.args ?? {}));
    emit({ type: 'tool_result', id: call.id, name: call.name, ok: true, result: out });
    return { role: 'tool', callId: call.id, name: call.name, content: JSON.stringify(out).slice(0, MAX_TOOL_TEXT) };
  } catch (e) {
    const msg = e instanceof AgentError ? `${e.code}: ${e.message}` : 'Internal error, please retry';
    if (!(e instanceof AgentError)) console.error('[assistant] tool', call.name, e);
    emit({ type: 'tool_result', id: call.id, name: call.name, ok: false, result: msg });
    return { role: 'tool', callId: call.id, name: call.name, content: msg, isError: true };
  }
}

const refused = (c: ToolCall): ChatMessage =>
  ({ role: 'tool', callId: c.id, name: c.name, content: 'The creator did not allow this action. Do not retry it unless they ask.', isError: true });

/**
 * One turn: an optional new message and/or the creator's decisions on pending actions, then the model works
 * until it answers without tools, asks for a permission, or reaches MAX_STEPS. The conversation is saved after each step.
 */
export async function runTurn(u: SessionUser, conv: Conversation, input: { message?: string; decisions?: Record<string, 'allow' | 'deny'>; lang: string },
  emit: (e: AssistantEvent) => void): Promise<void> {
  // 1. Settle pending actions: allowed ones run, the others (or all of them, if the creator wrote instead) are refused.
  if (conv.pending.length) {
    const allowed = conv.pending.filter((c) => input.decisions?.[c.id] === 'allow' && !input.message);
    for (const c of conv.pending) conv.messages.push(allowed.includes(c) ? await runTool(u, c, emit) : refused(c));
    conv.pending = [];
    if (!allowed.length && !input.message) {
      // Everything refused: stop here and wait for the creator, like a coding agent does (no model call that would ask again).
      const text = input.lang === 'en' ? 'OK, I did not do it. Tell me what you would like instead.' : 'D’accord, je n’ai rien lancé. Dites-moi ce que vous préférez.';
      conv.messages.push({ role: 'assistant', content: text });
      conv.id = await saveConversation(u.id, conv);
      emit({ type: 'conversation', id: conv.id, title: conv.title });
      emit({ type: 'assistant', text, calls: [] });
      return;
    }
  }
  if (input.message) {
    conv.messages.push({ role: 'user', content: input.message });
    if (!conv.title) conv.title = input.message.replace(/\s+/g, ' ').slice(0, 60);
  }
  conv.id = await saveConversation(u.id, conv);
  emit({ type: 'conversation', id: conv.id, title: conv.title });

  const system = await systemPrompt(u, input.lang);
  for (let step = 0; step < MAX_STEPS; step++) {
    const history = startAtUser(conv.messages.slice(-CONTEXT_MESSAGES));
    let r;
    try {
      r = await chatStep(u.id, conv.engine, system, history, TOOL_SPECS);
    } catch (e) {
      const m = (e as Error).message;
      console.error('[assistant] model', conv.engine, m);
      emit({ type: 'error', error: m === 'not_connected' ? 'not_connected' : m === 'ai_not_configured' ? 'ai_not_configured'
        : /\b(401|403)\b|invalid_key/.test(m) ? 'invalid_key' : /\b(402|429)\b|quota|credit/i.test(m) ? 'rate_limited' : 'ai_failed' });
      break;
    }
    conv.messages.push({ role: 'assistant', content: r.text, ...(r.calls.length ? { calls: r.calls } : {}), ...(r.raw ? { raw: r.raw } : {}) });
    emit({ type: 'assistant', text: r.text, calls: r.calls.map(({ id, name, args }) => ({ id, name, args })) });
    if (!r.calls.length) break;

    for (const c of r.calls) {
      if (toolByName(c.name)?.confirm) conv.pending.push(c);
      else conv.messages.push(await runTool(u, c, emit));
    }
    conv.id = await saveConversation(u.id, conv);
    if (conv.pending.length) {
      emit({ type: 'confirm', calls: conv.pending.map((c) => ({ id: c.id, name: c.name, title: toolTitle(c.name), args: c.args })) });
      return;
    }
    if (step === MAX_STEPS - 1) {
      conv.messages.push({ role: 'assistant', content: input.lang === 'en' ? 'I paused here: tell me to continue.' : 'Je fais une pause ici : dites-moi de continuer.' });
      emit({ type: 'assistant', text: (conv.messages[conv.messages.length - 1] as { content: string }).content, calls: [] });
    }
  }
  await saveConversation(u.id, conv);
}

/** What the page shows: user / assistant texts, tool cards, pending permissions. */
export async function publicConversation(userId: number, c: Conversation) {
  return {
    id: c.id, title: c.title, engine: c.engine, engineLabel: await engineLabel(userId, c.engine),
    messages: c.messages.map((m) => (m.role === 'tool'
      ? { role: 'tool', callId: m.callId, name: m.name, ok: !m.isError, result: m.isError ? m.content : safeJson(m.content) }
      : m.role === 'assistant' ? { role: 'assistant', content: m.content, calls: (m.calls ?? []).map(({ id, name, args }) => ({ id, name, args })) }
        : { role: 'user', content: m.content })),
    pending: c.pending.map((p) => ({ id: p.id, name: p.name, title: toolTitle(p.name), args: p.args })),
  };
}
const safeJson = (s: string) => { try { return JSON.parse(s); } catch { return s; } };
