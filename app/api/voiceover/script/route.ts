import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized } from '@/lib/session';
import { rateLimit } from '@/lib/rate-limit';
import { viralVoiceover, withTextEngine, LANG_NAMES } from '@/lib/groq';
import { textEngineFor } from '@/lib/ai/providers';
import { getBrandKit } from '@/lib/projects';

export const runtime = 'nodejs';
export const maxDuration = 90;

/** Text → viral voice-over script, written by Synthia or by one of the creator's own AI keys (multi-API). */
export async function POST(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  if (!rateLimit(`viral:${user.id}`, 40, 10 * 60_000)) return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  const b = await req.json().catch(() => ({}));
  if (typeof b.text !== 'string' || b.text.trim().length < 3) return NextResponse.json({ error: 'text_required' }, { status: 400 });
  const lang = LANG_NAMES[b.lang] ? b.lang : 'fr';
  let engine;
  try { engine = await textEngineFor(user.id, b.engine); } catch { return NextResponse.json({ error: 'not_connected' }, { status: 409 }); }
  if (!engine && !process.env.GROQ_API_KEY) return NextResponse.json({ error: 'ai_not_configured' }, { status: 501 });
  try {
    const brand = await getBrandKit(user.id);
    const r = await withTextEngine(engine, () => viralVoiceover({
      text: b.text, lang, platform: typeof b.platform === 'string' ? b.platform : undefined, seconds: Number(b.seconds) || 45,
      style: typeof b.style === 'string' ? b.style : undefined, keep: b.keep === true,
      context: typeof b.context === 'string' ? b.context : undefined, tone: brand.tone ?? undefined,
    }));
    const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');
    const list = (v: unknown, n: number, m: number) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, n).map((x) => x.slice(0, m)) : []);
    const script = str(r.script, 12000).trim();
    if (!script) return NextResponse.json({ error: 'ai_failed' }, { status: 503 });
    return NextResponse.json({ script, hooks: list(r.hooks, 5, 200), title: str(r.title, 120), caption: str(r.caption, 300), hashtags: list(r.hashtags, 12, 60) });
  } catch (e) {
    console.error('[voiceover script]', (e as Error).message);
    return NextResponse.json({ error: 'ai_failed' }, { status: 503 });
  }
}
