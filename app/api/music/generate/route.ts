import path from 'path';
import fs from 'fs';
import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized } from '@/lib/session';
import { rateLimit } from '@/lib/rate-limit';
import { hasQuota, quotaExceeded, getProject } from '@/lib/projects';
import { UPLOAD_DIR } from '@/lib/paths';
import { textEngineFor } from '@/lib/ai/providers';
import { saveMontageFile } from '@/lib/montage';
import { startMusic, getMusicJob, type MusicSource } from '@/lib/music-ai';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * AI music from a source. JSON { source: 'text', text } | { source: 'video', videoId } | { source: 'voice'|'image', token }
 * or multipart { source: 'voice'|'image', file }, plus { engine: 'synthia'|'replicate[:id]', textEngine, seconds, hint,
 * applyToVideo, musicVolume, description }. Returns { id }: poll GET ?id=.
 */
export async function POST(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  if (!rateLimit(`music:${user.id}`, 12, 60 * 60_000)) return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  let b: Record<string, unknown> = {};
  let uploaded: { token: string; kind: string } | null = null;
  try {
    if ((req.headers.get('content-type') ?? '').includes('multipart/form-data')) {
      const fd = await req.formData();
      for (const [k, v] of fd.entries()) if (typeof v === 'string') b[k] = v;
      const f = fd.get('file');
      if (f instanceof File && f.size) uploaded = saveMontageFile(user.id, Buffer.from(await f.arrayBuffer()));
      b.applyToVideo = b.applyToVideo === '1';
    } else b = await req.json().catch(() => ({}));
  } catch (e) {
    const m = (e as Error).message;
    return NextResponse.json({ error: ['too_large', 'unsupported'].includes(m) ? m : 'bad_request' }, { status: 400 });
  }

  let src: MusicSource;
  const token = uploaded?.token ?? (typeof b.token === 'string' ? b.token : '');
  const own = (kind: 'image' | 'audio') => {
    const exts = kind === 'image' ? 'jpg|png|webp' : 'wav|mp3|ogg|flac|m4a|webm';
    if (!new RegExp(`^mt_u${user.id}_[a-f0-9-]{36}\\.(${exts})$`).test(token)) return null;
    const p = path.join(UPLOAD_DIR, token);
    return fs.existsSync(p) ? p : null;
  };
  if (b.source === 'text') {
    if (typeof b.text !== 'string' || b.text.trim().length < 3) return NextResponse.json({ error: 'text_required' }, { status: 400 });
    src = { kind: 'text', text: b.text.slice(0, 12000) };
  } else if (b.source === 'video') {
    const p = typeof b.videoId === 'string' && /^[\w-]{8,64}$/.test(b.videoId) ? await getProject(b.videoId, user.id) : null;
    if (!p || p.status !== 'ready' || !p.outputFile) return NextResponse.json({ error: 'video_not_ready' }, { status: 400 });
    src = { kind: 'video', project: p };
  } else if (b.source === 'voice') {
    const f = own('audio'); if (!f) return NextResponse.json({ error: 'audio_required' }, { status: 400 });
    src = { kind: 'voice', file: f };
  } else if (b.source === 'image') {
    const f = own('image'); if (!f) return NextResponse.json({ error: 'image_required' }, { status: 400 });
    src = { kind: 'image', file: f, description: typeof b.description === 'string' ? b.description.slice(0, 500) : undefined };
  } else return NextResponse.json({ error: 'bad_request' }, { status: 400 });

  if (b.applyToVideo === true && !(await hasQuota(user.id))) return NextResponse.json(quotaExceeded(req.headers.get('x-lang')), { status: 402 });
  try {
    const id = await startMusic(user.id, src, {
      engine: typeof b.engine === 'string' && /^(synthia|replicate(:\d{1,10})?)$/.test(b.engine) ? b.engine : 'synthia',
      textEngine: await textEngineFor(user.id, b.textEngine).catch(() => null),
      seconds: Number(b.seconds) || undefined, hint: typeof b.hint === 'string' ? b.hint : undefined,
      applyToVideo: b.applyToVideo === true, musicVolume: Math.min(1, Math.max(0.02, Number(b.musicVolume) || 0.18)),
    });
    return NextResponse.json({ id });
  } catch (e) {
    const m = (e as Error).message;
    return NextResponse.json({ error: ['busy', 'not_connected'].includes(m) ? m : 'failed' }, { status: m === 'busy' ? 429 : 409 });
  }
}

export async function GET(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  const j = getMusicJob(user.id, req.nextUrl.searchParams.get('id') ?? '');
  if (!j) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  return NextResponse.json({ status: j.status, stage: j.stage, brief: j.brief ?? null, token: j.token ?? null, projectId: j.projectId ?? null, error: j.error ?? null });
}
