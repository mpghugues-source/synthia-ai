import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized } from '@/lib/session';
import { rateLimit } from '@/lib/rate-limit';
import { hasQuota, quotaExceeded } from '@/lib/projects';
import { CAMERA_EFFECTS, saveImage, startCameraEffect, ownReadyVideo, type CameraEffect, type Aspect } from '@/lib/camera-effects';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Camera effects (FFmpeg, no AI key): multipart with an "image" file, or a "videoId" of one of the user's
 * ready videos, plus effect, aspect, duration (image only, 2–30 s), strength (0.5–2). Poll /api/projects/:id.
 */
export async function POST(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  if (!rateLimit(`camera:${user.id}`, 20, 60 * 60_000)) return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  if (!(await hasQuota(user.id))) return NextResponse.json(quotaExceeded(req.nextUrl.searchParams.get('lang')), { status: 402 });
  let fd: FormData;
  try { fd = await req.formData(); } catch { return NextResponse.json({ error: 'bad_request' }, { status: 400 }); }
  const str = (k: string) => { const v = fd.get(k); return typeof v === 'string' ? v : ''; };
  const effect = str('effect') as CameraEffect;
  if (!CAMERA_EFFECTS.includes(effect)) return NextResponse.json({ error: 'bad_effect' }, { status: 400 });
  const aspect: Aspect = str('aspect') === '16:9' || str('aspect') === '1:1' ? (str('aspect') as Aspect) : '9:16';
  const duration = Math.min(30, Math.max(2, Number(str('duration')) || 6));
  const strength = Math.min(2, Math.max(0.5, Number(str('strength')) || 1));
  const title = str('title').slice(0, 255) || null;
  const img = fd.get('image');
  try {
    if (img instanceof File && img.size > 0) {
      const imagePath = saveImage(Buffer.from(await img.arrayBuffer()));
      return NextResponse.json({ id: await startCameraEffect(user.id, { imagePath }, { effect, aspect, duration, strength, title }), status: 'rendering' });
    }
    const sourceProject = await ownReadyVideo(user.id, str('videoId'));
    if (!sourceProject) return NextResponse.json({ error: 'source_required' }, { status: 400 });
    return NextResponse.json({ id: await startCameraEffect(user.id, { sourceProject }, { effect, aspect, duration, strength, title }), status: 'rendering' });
  } catch (e) {
    const m = (e as Error).message;
    return NextResponse.json({ error: ['too_large', 'not_an_image'].includes(m) ? m : 'failed' }, { status: 400 });
  }
}
