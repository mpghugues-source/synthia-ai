import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized, notFound } from '@/lib/session';
import { isValidJobId } from '@/lib/paths';
import { getProject, updateProject } from '@/lib/projects';
import { generateKit, cleanPackages } from '@/lib/kit';
import { rateLimit } from '@/lib/rate-limit';
import {
  readKit, writeKit, rerenderKitThumb, applyKitPoster, cleanHashtags, safeAccent,
} from '@/lib/packaging';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 95;

type Ctx = { params: Promise<{ id: string }> };

async function owned(ctx: Ctx) {
  const user = await currentUser();
  if (!user) return { error: unauthorized() };
  const { id } = await ctx.params;
  if (!isValidJobId(id)) return { error: notFound() };
  const project = await getProject(id, user.id);
  if (!project) return { error: notFound() };
  return { user, project };
}

export async function GET(_req: NextRequest, ctx: Ctx) {
  const r = await owned(ctx);
  if ('error' in r) return r.error;
  return NextResponse.json({ kit: readKit(r.project.id) });
}

/**
 * Generate the kit: { lang, engine?, subject?, accent?, platform? }.
 * Texts are written by the chosen AI, then proofread; thumbnails are rendered from the video itself.
 */
export async function POST(req: NextRequest, ctx: Ctx) {
  const r = await owned(ctx);
  if ('error' in r) return r.error;
  const { user, project } = r;
  if (project.status !== 'ready' || !project.outputFile) return NextResponse.json({ error: 'video_not_ready' }, { status: 409 });
  if (!rateLimit(`kit:${user.id}`, 20, 60 * 60_000)) {
    return NextResponse.json({ error: 'Too many requests, try again later.' }, { status: 429 });
  }
  const b = await req.json().catch(() => ({}));
  try {
    const kit = await generateKit(user.id, project, { lang: b.lang, engine: b.engine, subject: b.subject, accent: b.accent, platform: b.platform });
    return NextResponse.json({ kit });
  } catch (e) {
    const m = (e as Error).message;
    if (m === 'subject_required') return NextResponse.json({ error: m }, { status: 400 });
    if (m === 'not_connected') return NextResponse.json({ error: 'This AI is not connected: add its key in AI connections.' }, { status: 409 });
    if (m === 'ai_not_configured') return NextResponse.json({ error: 'AI not configured' }, { status: 501 });
    if (m === 'thumbnail_failed') return NextResponse.json({ error: m }, { status: 500 });
    return NextResponse.json({ error: 'AI request failed, please retry.' }, { status: 503 });
  }
}

/**
 * Edit / apply: { packages?, description?, hashtags?, caption?, rerender?: index, accent?, apply?: index }.
 * `apply` puts that package's title + hashtags on the video and its thumbnail as the poster (and as the YouTube thumbnail).
 */
export async function PATCH(req: NextRequest, ctx: Ctx) {
  const r = await owned(ctx);
  if ('error' in r) return r.error;
  const { project } = r;
  const kit = readKit(project.id);
  if (!kit) return NextResponse.json({ error: 'no_kit' }, { status: 404 });
  const b = await req.json().catch(() => ({}));

  if (Array.isArray(b.packages)) {
    const next = cleanPackages(b.packages);
    if (next.length === kit.packages.length) kit.packages = next.map((p, i) => ({ ...p, angle: p.angle || kit.packages[i].angle }));
  }
  if (typeof b.description === 'string') kit.description = b.description.slice(0, 4500).replace(/[<>]/g, '');
  if (Array.isArray(b.hashtags)) kit.hashtags = cleanHashtags(b.hashtags, 30);
  if (typeof b.caption === 'string') kit.caption = b.caption.slice(0, 300).replace(/[<>]/g, '');

  if (Number.isInteger(b.rerender) && b.rerender >= 0 && b.rerender < kit.packages.length) {
    try {
      if (b.accent !== undefined) kit.accent = safeAccent(b.accent, kit.accent);
      await rerenderKitThumb(project, kit.packages[b.rerender], b.rerender, safeAccent(kit.accent));
    } catch (e) {
      console.error('[kit] rerender', e);
      return NextResponse.json({ error: 'thumbnail_failed' }, { status: 500 });
    }
  }

  if (Number.isInteger(b.apply) && b.apply >= 0 && b.apply < kit.packages.length) {
    kit.chosen = b.apply;
    const pkg = kit.packages[b.apply];
    const thumbFile = await applyKitPoster(project, b.apply).catch(() => null);
    await updateProject(project.id, { title: pkg.title, hashtags: kit.hashtags, ...(thumbFile ? { thumbFile } : {}) });
  } else if (kit.chosen !== null && (typeof b.description === 'string' || Array.isArray(b.hashtags) || Array.isArray(b.packages))) {
    // Already applied: keep the video's title/hashtags in step with the edits.
    await updateProject(project.id, { title: kit.packages[kit.chosen]?.title ?? project.title, hashtags: kit.hashtags });
  }
  kit.updatedAt = new Date().toISOString();
  writeKit(project.id, kit);
  return NextResponse.json({ kit, version: Date.now() });
}
