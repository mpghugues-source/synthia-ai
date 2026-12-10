import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized, notFound } from '@/lib/session';
import { rateLimit } from '@/lib/rate-limit';
import { isDraftId } from '@/lib/drafts';
import { parseEngine, getConnection } from '@/lib/ai/providers';
import { loadConversation, runTurn, type AssistantEvent, type Conversation } from '@/lib/assistant/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 900;

/** One turn at a time per conversation (a double click must not run the tools twice). */
const busy = new Set<string>();

/**
 * Send a message and/or decisions on pending actions:
 * { conversationId?, message?, decisions?: { [callId]: 'allow' | 'deny' }, engine?, lang? }.
 * The answer is a Server-Sent Events stream (the creator sees each step live; keeps Cloudflare's 100 s limit away).
 */
export async function POST(req: NextRequest) {
  const user = await currentUser();
  if (!user) return unauthorized();
  if (!rateLimit(`assistant:${user.id}`, 40, 10 * 60_000)) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  }
  const b = await req.json().catch(() => ({}));
  const message = typeof b.message === 'string' ? b.message.trim().slice(0, 8000) : '';
  const decisions: Record<string, 'allow' | 'deny'> = {};
  if (b.decisions && typeof b.decisions === 'object') {
    for (const [k, v] of Object.entries(b.decisions)) if (v === 'allow' || v === 'deny') decisions[String(k).slice(0, 64)] = v;
  }
  const lang = b.lang === 'en' ? 'en' : 'fr';

  let conv: Conversation | null;
  if (b.conversationId) {
    if (!isDraftId(b.conversationId)) return notFound();
    conv = await loadConversation(user.id, b.conversationId);
    if (!conv) return notFound();
  } else {
    if (!message) return NextResponse.json({ error: 'message_required' }, { status: 400 });
    conv = { id: null, title: null, engine: 'synthia', messages: [], pending: [] };
  }
  if (!message && !conv.pending.length) return NextResponse.json({ error: 'message_required' }, { status: 400 });

  if (typeof b.engine === 'string' && b.engine !== conv.engine) {
    if (b.engine === 'synthia') conv.engine = 'synthia';
    else {
      const e = parseEngine(b.engine);
      const c = e ? (e.id ? await getConnection(user.id, e.id) : await getConnection(user.id, e.provider)) : null;
      if (!e || !c || c.provider !== e.provider || !c.textModel) return NextResponse.json({ error: 'not_connected' }, { status: 409 });
      conv.engine = b.engine;
    }
  }

  const lockKey = conv.id ?? `new:${user.id}`;
  if (busy.has(lockKey)) return NextResponse.json({ error: 'busy' }, { status: 409 });
  busy.add(lockKey);

  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let open = true;
      const send = (chunk: string) => { if (!open) return; try { controller.enqueue(enc.encode(chunk)); } catch { open = false; } };
      const emit = (e: AssistantEvent) => send(`data: ${JSON.stringify(e)}\n\n`);
      const ping = setInterval(() => send(': ping\n\n'), 15_000);
      send(': start\n\n');
      try {
        await runTurn(user, conv!, { message: message || undefined, decisions, lang }, emit);
      } catch (e) {
        console.error('[assistant]', e);
        emit({ type: 'error', error: 'internal' });
      } finally {
        clearInterval(ping);
        busy.delete(lockKey);
        emit({ type: 'done' });
        if (open) { try { controller.close(); } catch { /* closed */ } }
      }
    },
    cancel() { /* the turn goes on and is saved; the page reloads the conversation */ },
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    },
  });
}
