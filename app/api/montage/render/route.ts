import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized } from '@/lib/session';
import { rateLimit } from '@/lib/rate-limit';
import { hasQuota, quotaExceeded } from '@/lib/projects';
import { textEngineFor, getConnection } from '@/lib/ai/providers';
import { parseTimeline, startMontage } from '@/lib/montage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ERRORS = ['no_clips', 'video_not_ready', 'too_long', 'bad_image', 'bad_audio', 'image_expired', 'audio_expired', 'bad_voice', 'sample_missing', 'not_connected'];

/** Render an editing-studio timeline (see lib/montage.ts) → { id }, poll /api/projects/:id. */
export async function POST(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  if (!rateLimit(`montage:${user.id}`, 15, 60 * 60_000)) return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  if (!(await hasQuota(user.id))) return NextResponse.json(quotaExceeded(req.headers.get('x-lang')), { status: 402 });
  const b = await req.json().catch(() => null);
  if (!b || typeof b !== 'object') return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  try {
    const t = await parseTimeline(user.id, b);
    for (const v of t.voices) {
      if (v.type === 'tts' && v.own) {
        const c = await getConnection(user.id, v.own.connectionId ?? v.own.provider);
        if (!c || c.provider !== v.own.provider) throw new Error('not_connected');
      }
    }
    const engine = await textEngineFor(user.id, b.engine).catch(() => null);
    return NextResponse.json({ id: await startMontage(user.id, t, engine), status: 'rendering' });
  } catch (e) {
    const m = (e as Error).message;
    return NextResponse.json({ error: ERRORS.includes(m) ? m : 'bad_request' }, { status: m === 'not_connected' ? 409 : 400 });
  }
}
