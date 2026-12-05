import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized } from '@/lib/session';
import { rateLimit } from '@/lib/rate-limit';
import { LANG_NAMES } from '@/lib/groq';
import { saveAudio, startTranscript, getTranscript, ownReadySource } from '@/lib/voiceover';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Voice-over source → text. Multipart { audio (voice note / recording, 25 MB max), lang, keepSample } or
 * JSON { videoId (a ready video of the Library), lang, keepSample }. Returns { id }: poll GET ?id=.
 * keepSample=1 keeps a short sample of the voice to clone it (the creator's own voice).
 */
export async function POST(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  if (!rateLimit(`vo-tr:${user.id}`, 20, 60 * 60_000)) return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  try {
    if ((req.headers.get('content-type') ?? '').includes('multipart/form-data')) {
      const fd = await req.formData();
      const f = fd.get('audio');
      if (!(f instanceof File) || !f.size) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
      const lang = LANG_NAMES[String(fd.get('lang'))] ? String(fd.get('lang')) : 'auto';
      const audioPath = saveAudio(Buffer.from(await f.arrayBuffer()));
      return NextResponse.json({ id: startTranscript(user.id, { audioPath }, lang, fd.get('keepSample') === '1') });
    }
    const b = await req.json().catch(() => ({}));
    const video = await ownReadySource(user.id, b.videoId);
    if (!video) return NextResponse.json({ error: 'source_required' }, { status: 400 });
    const lang = LANG_NAMES[b.lang] ? b.lang : 'auto';
    return NextResponse.json({ id: startTranscript(user.id, { video }, lang, b.keepSample === true) });
  } catch (e) {
    const m = (e as Error).message;
    return NextResponse.json({ error: ['too_large', 'not_audio', 'busy'].includes(m) ? m : 'failed' }, { status: m === 'busy' ? 429 : 400 });
  }
}

export async function GET(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  const j = getTranscript(user.id, req.nextUrl.searchParams.get('id') ?? '');
  if (!j) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  return NextResponse.json({ status: j.status, text: j.text ?? null, seconds: j.seconds ?? null, sample: j.sample ?? null, error: j.error ?? null });
}
