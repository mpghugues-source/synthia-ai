import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { v4 as uuidv4 } from 'uuid';
import { OUTPUT_DIR, UPLOAD_DIR } from './paths';
import { createProject, updateProject, getBrandKit, getProject, getProjectAnyUser, type Project } from './projects';
import { probeVideo } from './media-import';
import { transcribe, whisperAvailable } from './qa/listen';
import { qaScript, qaVoice, QaError, type QaReport } from './qa';
import { applyLexicon } from './qa/lexicon';
import { synthesizeLongText } from './tts-chunker';
import { generateWordSRT, transcribeWithTimestamps } from './whisper-sync';
import { generateSRT, renderVideo, srtToAss } from './ffmpeg-studio';
import { finalizeRender } from './render-jobs';
import type { JsonEngine } from './groq';
import { speakWithOwnKey, type VoiceChoice } from './ai/voice';

/**
 * Viral voice-overs ("Voix off virale"): from a TEXT, a VOICE recording or a VIDEO.
 *  1. Source → text: typed text, or a voice note / a video transcribed by whisper.cpp (local), Groq Whisper as backup.
 *  2. Text → viral script: rewritten by the AI the creator picks (Synthia or one of their own keys, multi-API).
 *  3. Script → voice: Synthia's voices, the creator's own voice keys (ElevenLabs / OpenAI TTS, several keys with
 *     automatic failover = multi-API), or the creator's OWN voice cloned by XTTS from their recording.
 *  4. Voice → video: laid over the creator's video (original sound muted, lowered or kept, video looped if shorter),
 *     or over a branded background, with word-timed captions. Then the usual 100 % quality control and approval.
 */

const run = promisify(execFile);
export const SAMPLES_DIR = path.resolve(/*turbopackIgnore: true*/ process.env.VOICE_SAMPLES_DIR ?? path.join(process.cwd(), 'voice-samples'));
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const MAX_SOURCE_SECONDS = 10 * 60;

export type OriginalAudio = 'mute' | 'duck' | 'keep';
export type VoAspect = '9:16' | '16:9' | '1:1' | 'source';
const SIZES: Record<Exclude<VoAspect, 'source'>, [number, number]> = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1080, 1080] };

// ── Uploaded audio ───────────────────────────────────────────────────────────

/** Real audio signature (the browser's MIME type is not trusted). Browser recordings are WebM/Opus or Ogg. */
export function audioExt(buf: Buffer): string | null {
  const a = buf.subarray(0, 16).toString('latin1');
  const hex = buf.subarray(0, 4).toString('hex');
  if (a.startsWith('RIFF') && a.slice(8, 12) === 'WAVE') return 'wav';
  if (a.startsWith('ID3') || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return 'mp3';
  if (a.startsWith('OggS')) return 'ogg';
  if (a.startsWith('fLaC')) return 'flac';
  if (a.slice(4, 8) === 'ftyp') return 'm4a';
  if (hex === '1a45dfa3') return 'webm';
  return null;
}

export function saveAudio(buf: Buffer): string {
  if (buf.length > MAX_AUDIO_BYTES) throw new Error('too_large');
  const ext = audioExt(buf);
  if (!ext) throw new Error('not_audio');
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const p = path.join(UPLOAD_DIR, `vo_in_${uuidv4()}.${ext}`);
  fs.writeFileSync(p, buf);
  return p;
}

async function mediaSeconds(file: string): Promise<{ seconds: number; hasAudio: boolean }> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { timeout: 60_000 });
  const j = JSON.parse(stdout);
  return { seconds: Number(j.format?.duration ?? 0), hasAudio: (j.streams ?? []).some((s: { codec_type: string }) => s.codec_type === 'audio') };
}

/** A creator's voice sample for cloning: their recording → 6–30 s mono WAV in voice-samples/, named after them. */
async function makeSample(userId: number, src: string): Promise<string> {
  fs.mkdirSync(SAMPLES_DIR, { recursive: true });
  const name = `u${userId}_${uuidv4().slice(0, 12)}.wav`;
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', src, '-vn', '-t', '30', '-ac', '1', '-ar', '22050',
    '-af', 'silenceremove=start_periods=1:start_threshold=-45dB,loudnorm=I=-18:TP=-2', '-c:a', 'pcm_s16le', path.join(SAMPLES_DIR, name)],
  { timeout: 120_000 });
  return name;
}

/** A sample name sent back by the browser: only the creator's own samples are accepted. */
export function ownSample(userId: number, name: unknown): string | null {
  if (typeof name !== 'string' || !new RegExp(`^u${userId}_[a-f0-9-]{12}\\.wav$`).test(name)) return null;
  const p = path.join(SAMPLES_DIR, name);
  return fs.existsSync(p) ? p : null;
}

// ── Step 1: transcription jobs (whisper can take longer than Cloudflare's 100 s) ──────────────────────────

interface TranscriptJob { userId: number; status: 'running' | 'done' | 'failed'; text?: string; seconds?: number; sample?: string | null; error?: string; at: number }
const jobs = new Map<string, TranscriptJob>();
const sweep = () => { for (const [k, j] of jobs) if (Date.now() - j.at > 3600_000) jobs.delete(k); };

async function transcribeAny(file: string, lang: string): Promise<string> {
  if (whisperAvailable()) return transcribe(file, lang);
  if (!process.env.GROQ_API_KEY) throw new Error('no_transcriber');
  const wav = `${file}.16k.mp3`;
  try {
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', wav], { timeout: 300_000 });
    return (await transcribeWithTimestamps(wav)).text;
  } finally { fs.rmSync(wav, { force: true }); }
}

let transcribing = 0;
/**
 * Start transcribing an uploaded audio file (deleted afterwards) or one of the user's videos (kept).
 * `keepSample`: also keep a voice sample to clone the creator's voice. Returns a job id to poll.
 */
export function startTranscript(userId: number, src: { audioPath?: string; video?: Project }, lang: string, keepSample: boolean): string {
  sweep();
  if ([...jobs.values()].filter((j) => j.userId === userId && j.status === 'running').length >= 2) throw new Error('busy');
  if (transcribing >= 3) throw new Error('busy');
  const id = uuidv4();
  const job: TranscriptJob = { userId, status: 'running', at: Date.now() };
  jobs.set(id, job);
  transcribing++;
  void (async () => {
    const file = src.audioPath ?? path.join(OUTPUT_DIR, path.basename(src.video?.outputFile ?? ''));
    try {
      const m = await mediaSeconds(file);
      if (!m.hasAudio) throw new Error('no_audio');
      if (m.seconds > MAX_SOURCE_SECONDS) throw new Error('too_long');
      job.seconds = Math.round(m.seconds);
      job.text = (await transcribeAny(file, lang)).replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim();
      if (!job.text) throw new Error('no_speech');
      job.sample = keepSample ? await makeSample(userId, file).catch(() => null) : null;
      job.status = 'done';
    } catch (e) {
      job.status = 'failed'; job.error = (e as Error).message.slice(0, 120);
    } finally {
      transcribing--;
      job.at = Date.now();
      if (src.audioPath) fs.rmSync(src.audioPath, { force: true });
    }
  })();
  return id;
}

export function getTranscript(userId: number, id: string): TranscriptJob | null {
  const j = jobs.get(id);
  return j && j.userId === userId ? j : null;
}

// ── Steps 3-4: voice + video, in the background ──────────────────────────────

export interface VoiceoverOptions {
  script: string; lang: string; title?: string | null; hashtags?: string[];
  voiceId?: string; samplePath?: string | null;              // Synthia's ElevenLabs voice, or the creator's cloned voice
  ownVoice?: VoiceChoice | null;                             // or a voice from the creator's own keys (multi-API)
  video?: Project | null; original: OriginalAudio; aspect: VoAspect;
  captionStyle?: 'box' | 'bold' | 'minimal' | 'neon' | 'none'; engine: JsonEngine | null;
}

let rendering = 0;
const waiting: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (rendering >= 2) await new Promise<void>((r) => waiting.push(r));
  rendering++;
  try { return await fn(); } finally { rendering--; waiting.shift()?.(); }
}

export const voicePathFor = (projectId: string) => path.join(OUTPUT_DIR, `vo_${projectId}.mp3`);

/** Create the project and render it in the background; returns the project id (poll /api/projects/:id). */
export async function startVoiceover(userId: number, o: VoiceoverOptions): Promise<string> {
  const id = uuidv4();
  const resolution = o.aspect === 'source' ? (o.video?.resolution ?? '1080x1920') : SIZES[o.aspect].join('x');
  await createProject({ id, userId, mode: 'voiceover', title: (o.title || o.script.split(/[.!?\n]/)[0]).slice(0, 120),
    script: o.script, hashtags: (o.hashtags ?? []).slice(0, 30), resolution, duration: 0,
    source: `voiceover:${o.video ? 'video' : 'text'}:${o.samplePath ? 'my-voice' : o.ownVoice ? o.ownVoice.provider : 'synthia'}`.slice(0, 40) });
  await updateProject(id, { status: 'rendering', qaStatus: 'running' });
  void slot(() => renderVoiceover(id, userId, o, resolution)).catch(async (e) => {
    console.error(`[voiceover ${id}]`, e);
    await updateProject(id, { status: 'failed', error: `Voix off : ${(e as Error).message}`.slice(0, 250) }).catch(() => {});
  });
  return id;
}

async function renderVoiceover(id: string, userId: number, o: VoiceoverOptions, resolution: string): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(OUTPUT_DIR, `vo_tmp_${id.slice(0, 8)}_`));
  try {
    // 1. Script: 0 spelling/grammar mistake before any voice is made (quality control step 1)
    let script: string;
    try { script = await qaScript(id, o.script, o.lang, o.engine); } catch (e) { if (e instanceof QaError) return; throw e; }
    const spoken = await applyLexicon(userId, o.lang, script);

    // 2. Voice: ElevenLabs, or the creator's own voice (XTTS clone)
    let voice: string;
    if (o.ownVoice) {
      voice = path.join(tmp, 'voice.mp3');
      try { await speakWithOwnKey(userId, o.ownVoice, spoken, o.lang, voice); } catch (e) {
        const st = (e as { response?: { status?: number } }).response?.status;
        throw new Error(`${o.ownVoice.provider} ${st ?? ''} ${(e as Error).message}`.replace(/\s+/g, ' ').slice(0, 160));
      }
    } else {
      const tts = await synthesizeLongText({ text: spoken, voiceId: o.voiceId, language: o.lang, outputPath: path.join(tmp, 'voice.mp3'),
        outputDir: tmp, jobId: id, speakerWavPath: o.samplePath ?? undefined });
      voice = tts.outputPath;
    }

    // 3. Voice check: clear, unsaturated, 100 % of the words heard as written (steps 2-3)
    const prev = (await getProjectAnyUser(id))?.qaReport as QaReport | null;
    try { await qaVoice(id, voice, script, o.lang, prev); } catch (e) { if (e instanceof QaError) return; throw e; }
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', voice, '-c:a', 'libmp3lame', '-b:a', '192k', voicePathFor(id)], { timeout: 300_000 });
    const seconds = Math.max(1, (await mediaSeconds(voice)).seconds);
    const duration = Math.ceil((seconds + 0.6) * 10) / 10;

    // 4. Captions timed on the real voice (Groq Whisper words), otherwise spread over the duration
    const srt = path.join(tmp, 'voice.srt');
    if (process.env.GROQ_API_KEY) await generateWordSRT(voicePathFor(id), srt).catch(() => generateSRT(script, srt, seconds));
    else generateSRT(script, srt, seconds);

    const brand = await getBrandKit(userId);
    const captionStyle = o.captionStyle ?? brand.captionStyle;
    const out = path.join(OUTPUT_DIR, `render_${id}.mp4`);
    if (o.video?.outputFile) {
      await overVideo(path.join(OUTPUT_DIR, path.basename(o.video.outputFile)), voice, srt, out, { resolution, duration, original: o.original, captionStyle, tmp });
    } else {
      await renderVideo({ voiceoverPath: voice, srtPath: srt, outputPath: out, duration, resolution: resolution as '1080x1920',
        captionStyle, watermark: brand.watermark });
    }
    await updateProject(id, { duration: Math.round(duration) });
    await finalizeRender(id, userId, out, { duration });      // thumbnail, quota, final check, waits for approval
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Lay the voice over the creator's video: cover-crop to the frame, loop the video if shorter, mix the original sound. */
async function overVideo(src: string, voice: string, srt: string, out: string,
  o: { resolution: string; duration: number; original: OriginalAudio; captionStyle: string; tmp: string }): Promise<void> {
  if (!fs.existsSync(src)) throw new Error('source video missing');
  const info = await probeVideo(src);
  let [w, h] = o.resolution.split('x').map(Number);
  if (!w || !h) { w = info.width; h = info.height; }
  w -= w % 2; h -= h % 2;
  let vf = `[0:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1,fps=30`;
  if (o.captionStyle !== 'none' && fs.existsSync(srt) && fs.statSync(srt).size > 0) {
    const ass = path.join(o.tmp, 'captions.ass');
    srtToAss(srt, ass, o.captionStyle, w, h);
    vf += `,subtitles='${ass.replace(/\\/g, '/').replace(/'/g, "\\'").replace(/:/g, '\\:')}'`;
  }
  vf += '[v]';
  const level = o.original === 'keep' ? 0.45 : 0.12;
  const af = o.original !== 'mute' && info.hasAudio
    ? `[0:a]volume=${level}[o];[1:a]volume=1.0[vo];[vo][o]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.89[a]`
    : '[1:a]anull[a]';
  await run('ffmpeg', ['-y', '-loglevel', 'error', '-stream_loop', '-1', '-i', src, '-i', voice,
    '-filter_complex', `${vf};${af}`, '-map', '[v]', '-map', '[a]', '-t', String(o.duration),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart', '-threads', '4', out], { timeout: 45 * 60_000 });
}

export async function ownReadySource(userId: number, videoId: unknown): Promise<Project | null> {
  if (typeof videoId !== 'string' || !/^[\w-]{8,64}$/.test(videoId)) return null;
  const p = await getProject(videoId, userId);
  return p && p.status === 'ready' && p.outputFile ? p : null;
}
