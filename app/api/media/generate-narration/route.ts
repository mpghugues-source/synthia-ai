import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { rateLimit } from '@/lib/rate-limit';
import { currentUser, unauthorized, notFound } from '@/lib/session';
import { OUTPUT_DIR, safeMediaPath, safeMediaPaths, isValidJobId } from '@/lib/paths';
import { createProject, getProject, updateProject, hasQuota, quotaExceeded } from '@/lib/projects';
import { launchNarration, type PipelineParams } from '@/lib/narration-pipeline';

export const runtime = 'nodejs';
export const maxDuration = 600;

/**
 * Always runs in the background (a long text easily exceeds the 100 s a request may take through
 * Cloudflare); the browser polls /api/media/narration-status/:jobId.
 */
export async function POST(req: NextRequest) {
  const user = await currentUser();
  if (!user) return unauthorized();
  if (!rateLimit(`gen-narr:${user.id}`, 6, 10 * 60_000)) {
    return NextResponse.json({ error: 'Too many requests, try again in a few minutes.' }, { status: 429 });
  }
  try {
    const body = await req.json();
    const {
      text, voiceId, lang = 'fr', title = null,
      resolution = '1080x1920', musicVolume = 0.15,
      generateImages = false, imageCount = 4, imageStyle,
      addMusic = false, musicMood = 'calm', musicBpm = 90,
    } = body;

    if (typeof text !== 'string' || !text.trim()) {
      return NextResponse.json({ error: 'text is required' }, { status: 400 });
    }
    if (text.length > 200_000) {
      return NextResponse.json({ error: 'text is too long (200 000 characters max)' }, { status: 400 });
    }
    if (!(await hasQuota(user.id))) {
      return NextResponse.json(quotaExceeded(req.headers.get('x-lang')), { status: 402 });
    }

    const outputDir = OUTPUT_DIR;
    fs.mkdirSync(outputDir, { recursive: true });
    let jobId: string;
    if (body.jobId !== undefined && body.jobId !== null && body.jobId !== '') {
      if (!isValidJobId(body.jobId) || !(await getProject(body.jobId, user.id))) return notFound();
      jobId = body.jobId;
    } else {
      jobId = randomUUID().replace(/-/g, '').slice(0, 12);
      await createProject({ id: jobId, userId: user.id, mode: 'narration' });
    }
    await updateProject(jobId, {
      mode: 'narration', title: typeof title === 'string' ? title.slice(0, 255) : null,
      script: text.trim(), resolution: String(resolution), status: 'rendering', error: null,
    });
    console.log(`[narration] jobId=${jobId}, user=${user.id}, chars=${text.trim().length}`);

    const params: PipelineParams = {
      text: text.trim(), voiceId, lang, title,
      imagePaths: safeMediaPaths(body.imagePaths), resolution, musicVolume,
      generateImages, imageCount: Math.min(Number(imageCount) || 4, 8), imageStyle,
      addMusic, musicMood, musicBpm, uploadedMusicPath: safeMediaPath(body.uploadedMusicPath) ?? undefined,
    };

    launchNarration(params, jobId, outputDir, user.id);
    return NextResponse.json({
      success: true,
      data: { jobId, voiceReady: false, videoReady: false, musicPending: addMusic },
    });
  } catch (err) {
    console.error('[generate-narration]', err);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
