import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized } from '@/lib/session';
import { rateLimit } from '@/lib/rate-limit';
import { saveMontageFile } from '@/lib/montage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Editor media: a picture (JPEG/PNG/WebP) or an audio file (voice, music; 50 MB max). Returns { token, kind }. */
export async function POST(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  if (!rateLimit(`mt-up:${user.id}`, 60, 10 * 60_000)) return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  try {
    const f = (await req.formData()).get('file');
    if (!(f instanceof File) || !f.size) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
    return NextResponse.json(saveMontageFile(user.id, Buffer.from(await f.arrayBuffer())));
  } catch (e) {
    const m = (e as Error).message;
    return NextResponse.json({ error: ['too_large', 'unsupported'].includes(m) ? m : 'failed' }, { status: 400 });
  }
}
