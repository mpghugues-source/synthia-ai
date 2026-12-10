import path from 'path';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { synthesizeLongText } from './tts-chunker';
import { qaScript, qaVoice, QaError, type QaReport } from './qa';
import { applyLexicon } from './qa/lexicon';
import { renderVideo } from './ffmpeg-studio';
import { generateImagesFromScript, stabilityEnabled } from './stability';
import { generateWordSRT } from './whisper-sync';
import { generateMusic, type MusicMood } from './musicgen';
import { OUTPUT_DIR } from './paths';
import { createProject, getProjectAnyUser, updateProject, getBrandKit } from './projects';
import { finalizeRender } from './render-jobs';

/**
 * Narration pipeline (text → checked script → voice → 100 % pronunciation check → subtitles → images → video),
 * always in the background. Used by the Studio (/api/media/generate-narration) and by the AI assistant.
 */

export interface PipelineParams {
  text: string; voiceId?: string; lang: string; title: string | null;
  imagePaths: string[]; resolution: string; musicVolume: number;
  generateImages: boolean; imageCount: number; imageStyle?: string;
  addMusic: boolean; musicMood: string; musicBpm: number; uploadedMusicPath?: string;
}

async function runPipeline(params: PipelineParams, jobId: string, outputDir: string, userId: number): Promise<void> {
  const {
    text, voiceId, lang, title, imagePaths, resolution, musicVolume,
    generateImages, imageCount, imageStyle,
    addMusic, musicMood, musicBpm, uploadedMusicPath,
  } = params;

  const voiceInitPath = path.join(outputDir, `voice_${jobId}.mp3`);
  const outputPath    = path.join(outputDir, `render_${jobId}.mp4`);

  // Start music generation immediately in background (fire-and-forget).
  // MusicGen takes 30-120 min on CPU — never block the video render on it.
  if (addMusic && !uploadedMusicPath) {
    const estimatedDuration = Math.max(30, Math.ceil(text.split(/\s+/).length / 2.5));
    console.log(`[narration] starting music in background (mood=${musicMood}, ~${estimatedDuration}s)`);
    generateMusic({ mood: musicMood as MusicMood, bpm: musicBpm, duration: estimatedDuration, outputDir, jobId })
      .then(() => console.log(`[narration] music ready for job ${jobId}`))
      .catch((e) => console.warn(`[narration] music failed for job ${jobId}:`, e));
  }

  // Quality control step 1: 0 grammar / spelling error before the voice (auto-corrected, else held)
  let checked: string;
  try { checked = await qaScript(jobId, text, lang, null); } catch (e) { if (e instanceof QaError) return; throw e; }
  const spoken = await applyLexicon(userId, lang, checked);

  // Voice synthesis (the voice reads the lexicon spelling; subtitles keep the checked text)
  const ttsResult = await synthesizeLongText({ text: spoken, voiceId, language: lang, outputPath: voiceInitPath, outputDir, jobId });
  const { duration, outputPath: voicePath } = ttsResult;
  console.log(`[narration] voice done, engine=${ttsResult.engine}, duration=${duration.toFixed(1)}s`);

  // Quality control steps 2-3: 100 % pronunciation (local whisper) and a clear, unsaturated voice — before the render
  try {
    await qaVoice(jobId, voicePath, checked, lang, (await getProjectAnyUser(jobId))?.qaReport as QaReport | null);
  } catch (e) { if (e instanceof QaError) return; throw e; }

  // Word-level SRT via Groq Whisper
  let srtPath: string | undefined;
  if (process.env.GROQ_API_KEY && duration < 1500) {
    try {
      const r = await generateWordSRT(voicePath, path.join(outputDir, `voice_${jobId}.srt`));
      srtPath = r.srtPath;
    } catch (e) { console.warn('[narration] whisper failed:', e); }
  }

  // AI images (Stability AI)
  let finalImagePaths = [...imagePaths];
  if (generateImages && stabilityEnabled() && finalImagePaths.length === 0) {
    try {
      finalImagePaths = await generateImagesFromScript({
        script: text, title, resolution: resolution as '1080x1920' | '1920x1080' | '1080x1080',
        outputDir, jobId, count: imageCount, style: imageStyle,
      });
    } catch (e) { console.warn('[narration] image gen failed:', e); }
  }

  // Render video WITHOUT music — add music later when ready (see add-narration-music route)
  const brand = await getBrandKit(userId);
  const finalPath = await renderVideo({
    captionStyle: brand.captionStyle,
    watermark: brand.watermark,
    voiceoverPath: voicePath,
    imagePaths: finalImagePaths,
    outputPath,
    subtitleText: !srtPath && checked.length <= 8000 ? checked : undefined,
    srtPath,
    duration: Math.ceil(duration),
    musicPath: uploadedMusicPath,  // only use uploaded music immediately (it's already on disk)
    musicVolume,
    resolution: resolution as '1080x1920' | '1920x1080' | '1080x1080',
  });

  const meta = {
    jobId, title,
    script: text.slice(0, 500) + (text.length > 500 ? '…' : ''),
    hashtags: [], duration: Math.ceil(duration), platforms: [],
    hasImages: finalImagePaths.length > 0, hasClips: false, mode: 'narration',
    whisperSync: Boolean(srtPath),
    musicPending: addMusic && !uploadedMusicPath,  // MusicGen still running
    musicVolume,
    videoReady: true,
    outputPath: finalPath, fileSize: fs.statSync(finalPath).size,
    renderedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(outputDir, `render_${jobId}.json`), JSON.stringify({ ...meta, userId }, null, 2));
  await finalizeRender(jobId, userId, finalPath, { duration: Math.ceil(duration) });
}

export function launchNarration(params: PipelineParams, jobId: string, outputDir: string, userId: number): void {
  runPipeline(params, jobId, outputDir, userId).catch(async (e) => {
    console.error(`[narration-bg] pipeline failed for job ${jobId}:`, e);
    const msg = e instanceof Error ? e.message : String(e);
    void msg;
    try { fs.writeFileSync(path.join(outputDir, `narr_${jobId}_error.txt`), 'Narration failed, please retry.'); } catch { /* ignore */ }
    await updateProject(jobId, { status: 'failed', error: 'La narration a échoué. Réessayez. / Narration failed, please retry.' }).catch(() => {});
  });
}


/** Create a narration project and start its pipeline; returns the project id. */
export async function startNarration(userId: number, p: { text: string; title: string | null; lang: string; resolution?: string; voiceId?: string }): Promise<string> {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const jobId = randomUUID().replace(/-/g, '').slice(0, 12);
  const resolution = ['1080x1920', '1920x1080', '1080x1080'].includes(p.resolution ?? '') ? p.resolution! : '1080x1920';
  await createProject({ id: jobId, userId, mode: 'narration' });
  await updateProject(jobId, { mode: 'narration', title: p.title ? p.title.slice(0, 255) : null, script: p.text.trim(), resolution, status: 'rendering', error: null });
  launchNarration({
    text: p.text.trim(), voiceId: p.voiceId, lang: p.lang, title: p.title, imagePaths: [], resolution, musicVolume: 0.15,
    generateImages: true, imageCount: 4, addMusic: false, musicMood: 'calm', musicBpm: 90,
  }, jobId, OUTPUT_DIR, userId);
  return jobId;
}
