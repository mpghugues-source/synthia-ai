import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { currentUser, unauthorized, notFound } from '@/lib/session';
import { OUTPUT_DIR, isValidJobId } from '@/lib/paths';
import { getProject } from '@/lib/projects';
import { rateLimit } from '@/lib/rate-limit';
import { renderChannelArt, frameOf, channelArtFile, safeAccent, CHANNEL_ART, type ChannelArtKind } from '@/lib/packaging';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const KINDS = Object.keys(CHANNEL_ART) as ChannelArtKind[];
const settingsFile = (userId: number) => path.join(OUTPUT_DIR, `channel_${userId}.json`);

/** ?kind=avatar|youtube|x|facebook → the image (add &download=1 to save it). Without kind → saved settings + what exists. */
export async function GET(req: NextRequest) {
  const user = await currentUser();
  if (!user) return unauthorized();
  const kind = req.nextUrl.searchParams.get('kind') as ChannelArtKind | null;
  if (!kind) {
    let settings = null;
    try { settings = JSON.parse(fs.readFileSync(settingsFile(user.id), 'utf8')); } catch { /* none yet */ }
    const files = KINDS.filter((k) => fs.existsSync(channelArtFile(user.id, k)));
    return NextResponse.json({ settings, files });
  }
  if (!KINDS.includes(kind)) return notFound();
  const file = channelArtFile(user.id, kind);
  if (!fs.existsSync(file)) return notFound();
  const download = req.nextUrl.searchParams.get('download') === '1';
  return new NextResponse(fs.readFileSync(file), {
    headers: {
      'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-cache',
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${kind === 'avatar' ? 'photo-profil' : `banniere-${kind}`}.jpg"`,
    },
  });
}

/** { name, tagline?, accent?, projectId? } → profile picture + YouTube, X and Facebook banners. */
export async function POST(req: NextRequest) {
  const user = await currentUser();
  if (!user) return unauthorized();
  if (!rateLimit(`art:${user.id}`, 20, 60 * 60_000)) {
    return NextResponse.json({ error: 'Too many requests, try again later.' }, { status: 429 });
  }
  const b = await req.json().catch(() => ({}));
  const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\r\n<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const name = clean(b.name, 40);
  const tagline = clean(b.tagline, 70);
  if (!name) return NextResponse.json({ error: 'name_required' }, { status: 400 });
  const accent = safeAccent(b.accent);

  let frame: string | null = null;
  if (isValidJobId(b.projectId)) {
    const p = await getProject(b.projectId, user.id);
    if (p?.status === 'ready') frame = await frameOf(p).catch(() => null);
  }
  try {
    const files = await renderChannelArt(user.id, { name, tagline, accent, frame });
    fs.writeFileSync(settingsFile(user.id), JSON.stringify({ name, tagline, accent, projectId: frame ? b.projectId : null }));
    return NextResponse.json({ files, version: Date.now() });
  } catch (e) {
    console.error('[brand art]', e);
    return NextResponse.json({ error: 'render_failed' }, { status: 500 });
  } finally {
    if (frame) fs.rmSync(frame, { force: true });
  }
}
