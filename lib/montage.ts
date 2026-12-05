import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { v4 as uuidv4 } from 'uuid';
import { OUTPUT_DIR, UPLOAD_DIR } from './paths';
import { createProject, updateProject, getProject, getBrandKit, CAPTION_STYLES, type CaptionStyle } from './projects';
import { probeVideo } from './media-import';
import { finalizeRender } from './render-jobs';
import { srtToAss, generateSRT } from './ffmpeg-studio';
import { generateWordSRT } from './whisper-sync';
import { synthesizeLongText } from './tts-chunker';
import { applyLexicon } from './qa/lexicon';
import { reviewUntilClean } from './qa/review';
import { voiceCheck } from './qa/audio';
import { listenCheck } from './qa/listen';
import type { QaStep } from './qa';
import { imageExt } from './camera-effects';
import { audioExt, ownSample } from './voiceover';
import { parseVoiceEngine, speakWithOwnKey, type VoiceChoice } from './ai/voice';
import { LANG_NAMES, type JsonEngine } from './groq';

/**
 * Synthia editing studio ("Montage"): a timeline of video clips (trimmed) and pictures, text overlays timed on the
 * timeline, voice tracks (AI voice from a script — Synthia, the creator's own keys or their cloned voice — or an
 * uploaded / recorded audio), background music, automatic captions. Rendered with FFmpeg in the background:
 *  1. each clip → a normalised segment (frame, 30 fps, stereo 44.1 kHz, optional fade);
 *  2. segments joined; video frozen on the last frame if the voices run longer;
 *  3. voices + music + original sound mixed (limiter, no saturation), texts and captions burnt in.
 * AI voices go through the usual quality control (0 mistake in the script, 100 % of words heard) before the render.
 */

const run = promisify(execFile);
const FONT = '/usr/share/fonts/dejavu-sans-fonts/DejaVuSans-Bold.ttf';
const SIZES: Record<string, [number, number]> = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1080, 1080] };
export const MAX_TIMELINE_SECONDS = 600;
const MAX_UPLOAD = 50 * 1024 * 1024;

// ── Media uploaded for the editor (pictures, audio, music) ───────────────────

/** Store an editor upload as mt_u<user>_<uuid>.<ext>; returns its token (the file name). */
export function saveMontageFile(userId: number, buf: Buffer): { token: string; kind: 'image' | 'audio' } {
  if (buf.length > MAX_UPLOAD) throw new Error('too_large');
  const img = imageExt(buf);
  const aud = img ? null : audioExt(buf);
  if (!img && !aud) throw new Error('unsupported');
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  // forget editor uploads older than 2 days
  for (const f of fs.readdirSync(UPLOAD_DIR)) {
    if (f.startsWith('mt_u')) { const p = path.join(UPLOAD_DIR, f); try { if (Date.now() - fs.statSync(p).mtimeMs > 2 * 86400_000) fs.rmSync(p, { force: true }); } catch { /* ignore */ } }
  }
  const token = `mt_u${userId}_${uuidv4()}.${img ?? aud}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, token), buf);
  return { token, kind: img ? 'image' : 'audio' };
}

function ownFile(userId: number, token: unknown, kind: 'image' | 'audio'): string {
  const exts = kind === 'image' ? 'jpg|png|webp' : 'wav|mp3|ogg|flac|m4a|webm';
  if (typeof token !== 'string' || !new RegExp(`^mt_u${userId}_[a-f0-9-]{36}\\.(${exts})$`).test(token)) throw new Error(`bad_${kind}`);
  const p = path.join(UPLOAD_DIR, token);
  if (!fs.existsSync(p)) throw new Error(`${kind}_expired`);
  return p;
}

// ── Timeline (validated: everything comes from the browser) ──────────────────

type Clip = { type: 'video'; file: string; in: number; out: number; hasAudio: boolean } | { type: 'image'; file: string; duration: number };
interface TextItem { text: string; start: number; end: number; pos: 'top' | 'center' | 'bottom'; size: 's' | 'm' | 'l'; color: string; box: boolean }
type VoiceItem = { type: 'tts'; script: string; start: number; own: VoiceChoice | null; voiceId?: string; sample?: string | null }
  | { type: 'audio'; file: string; start: number; volume: number };
export interface Timeline {
  aspect: '9:16' | '16:9' | '1:1'; clips: Clip[]; texts: TextItem[]; voices: VoiceItem[];
  music: { file: string; volume: number } | null; originalVolume: number; fade: boolean; captions: CaptionStyle;
  title: string | null; lang: string; duration: number;
}

const num = (v: unknown, min: number, max: number, d: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
const r2 = (n: number) => Math.round(n * 100) / 100;

export async function parseTimeline(userId: number, b: Record<string, unknown>): Promise<Timeline> {
  const aspect = (['9:16', '16:9', '1:1'].includes(b.aspect as string) ? b.aspect : '9:16') as Timeline['aspect'];
  const rawClips = Array.isArray(b.clips) ? b.clips.slice(0, 30) : [];
  if (!rawClips.length) throw new Error('no_clips');
  const clips: Clip[] = [];
  for (const c of rawClips as Record<string, unknown>[]) {
    if (c?.type === 'image') { clips.push({ type: 'image', file: ownFile(userId, c.file, 'image'), duration: r2(num(c.duration, 0.5, 60, 3)) }); continue; }
    const p = typeof c?.videoId === 'string' && /^[\w-]{8,64}$/.test(c.videoId) ? await getProject(c.videoId, userId) : null;
    if (!p || p.status !== 'ready' || !p.outputFile) throw new Error('video_not_ready');
    const file = path.join(OUTPUT_DIR, path.basename(p.outputFile));
    const info = await probeVideo(file);
    const inP = r2(num(c.in, 0, info.duration, 0));
    const outP = r2(num(c.out, inP + 0.3, info.duration, info.duration));
    clips.push({ type: 'video', file, in: inP, out: outP, hasAudio: info.hasAudio });
  }
  const base = clips.reduce((s, c) => s + (c.type === 'image' ? c.duration : c.out - c.in), 0);
  if (base > MAX_TIMELINE_SECONDS) throw new Error('too_long');

  const texts: TextItem[] = (Array.isArray(b.texts) ? b.texts.slice(0, 40) : []).flatMap((t: Record<string, unknown>) => {
    const text = typeof t?.text === 'string' ? t.text.replace(/[\u0000-\u0009\u000b-\u001f]/g, '').trim().slice(0, 200) : '';
    if (!text) return [];
    const start = r2(num(t.start, 0, MAX_TIMELINE_SECONDS, 0));
    return [{ text, start, end: r2(num(t.end, start + 0.2, MAX_TIMELINE_SECONDS, start + 3)),
      pos: (['top', 'center', 'bottom'].includes(t.pos as string) ? t.pos : 'center') as TextItem['pos'],
      size: (['s', 'm', 'l'].includes(t.size as string) ? t.size : 'm') as TextItem['size'],
      color: typeof t.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(t.color) ? t.color : '#FFFFFF', box: t.box !== false }];
  });

  const voices: VoiceItem[] = [];
  for (const v of (Array.isArray(b.voices) ? b.voices.slice(0, 10) : []) as Record<string, unknown>[]) {
    const start = r2(num(v?.start, 0, MAX_TIMELINE_SECONDS, 0));
    if (v?.type === 'audio') { voices.push({ type: 'audio', file: ownFile(userId, v.file, 'audio'), start, volume: num(v.volume, 0, 2, 1) }); continue; }
    const script = typeof v?.script === 'string' ? v.script.trim().slice(0, 5000) : '';
    if (script.length < 2) continue;
    const own = parseVoiceEngine(v.voiceEngine, v.voice);                      // throws bad_voice
    const sample = v.sample ? ownSample(userId, v.sample) : null;
    if (v.sample && !sample) throw new Error('sample_missing');
    voices.push({ type: 'tts', script, start, own, sample: own ? null : sample,
      voiceId: typeof v.voiceId === 'string' && /^[A-Za-z0-9]{10,40}$/.test(v.voiceId) ? v.voiceId : undefined });
  }
  const m = b.music as Record<string, unknown> | null;
  const music = m && m.file ? { file: ownFile(userId, m.file, 'audio'), volume: num(m.volume, 0, 1, 0.15) } : null;
  return {
    aspect, clips, texts, voices, music, originalVolume: num(b.originalVolume, 0, 1.5, 1), fade: b.fade === true,
    captions: (CAPTION_STYLES.includes(b.captions as CaptionStyle) ? b.captions : 'none') as CaptionStyle,
    title: typeof b.title === 'string' && b.title.trim() ? b.title.trim().slice(0, 120) : null,
    lang: LANG_NAMES[b.lang as string] ? (b.lang as string) : 'fr', duration: r2(base),
  };
}

// ── Render ───────────────────────────────────────────────────────────────────

let rendering = 0;
const waiting: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (rendering >= 2) await new Promise<void>((r) => waiting.push(r));
  rendering++;
  try { return await fn(); } finally { rendering--; waiting.shift()?.(); }
}

export async function startMontage(userId: number, t: Timeline, engine: JsonEngine | null): Promise<string> {
  const id = uuidv4();
  const script = t.voices.filter((v): v is Extract<VoiceItem, { type: 'tts' }> => v.type === 'tts').map((v) => v.script).join('\n\n');
  await createProject({ id, userId, mode: 'montage', title: t.title ?? (t.texts[0]?.text ?? 'Montage').slice(0, 120),
    script: script || null, resolution: SIZES[t.aspect].join('x'), duration: Math.round(t.duration), source: 'montage' });
  await updateProject(id, { status: 'rendering', qaStatus: 'running' });
  void slot(() => renderMontage(id, userId, t, engine)).catch(async (e) => {
    console.error(`[montage ${id}]`, e);
    await updateProject(id, { status: 'failed', error: `Montage : ${(e as Error).message}`.slice(0, 250) }).catch(() => {});
  });
  return id;
}

const ff = (args: string[], timeout = 30 * 60_000) => run('ffmpeg', ['-y', '-loglevel', 'error', ...args], { timeout, maxBuffer: 16 * 1024 * 1024 });
async function seconds(file: string): Promise<number> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nk=1:nw=1', file], { timeout: 60_000 });
  return Number(stdout.trim()) || 0;
}

async function renderMontage(id: string, userId: number, t: Timeline, engine: JsonEngine | null): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(OUTPUT_DIR, `mt_tmp_${id.slice(0, 8)}_`));
  const [W, H] = SIZES[t.aspect];
  try {
    // 1. AI voices: proofread to 0 mistake, speak, listen (100 %), check the sound — before any render
    const steps: QaStep[] = [];
    const voiceFiles: { file: string; start: number; volume: number; script?: string }[] = [];
    for (const [i, v] of t.voices.entries()) {
      if (v.type === 'audio') { voiceFiles.push({ file: v.file, start: v.start, volume: v.volume }); continue; }
      const g = await reviewUntilClean(v.script, t.lang, engine);
      steps.push({ step: 'grammar', ok: g.ok, summary: `voix ${i + 1} : ${g.ok ? `0 faute (${g.corrections.length} correction(s))` : `${g.remaining.length} faute(s) restante(s)`}`,
        details: { corrections: g.corrections.slice(0, 30), remaining: g.remaining.slice(0, 20) } });
      if (!g.ok) return hold(id, steps);
      const spoken = await applyLexicon(userId, t.lang, g.text);
      let file = path.join(tmp, `voice${i}.mp3`);
      if (v.own) await speakWithOwnKey(userId, v.own, spoken, t.lang, file);
      else file = (await synthesizeLongText({ text: spoken, voiceId: v.voiceId, language: t.lang, outputPath: file, outputDir: tmp,
        jobId: `${id}_${i}`, speakerWavPath: v.sample ?? undefined })).outputPath;
      const vc = await voiceCheck(file, g.text);
      steps.push({ step: 'voice', ok: vc.ok, summary: `voix ${i + 1} : ${vc.ok ? `claire, crête ${vc.stats.peakDb.toFixed(1)} dBFS, ${vc.wordsPerMinute} mots/min` : vc.problems.join(' ; ')}` });
      const l = await listenCheck(file, g.text, t.lang, 1);
      const gaps = l.gaps.slice(0, 3).map((x) => `« ${x.expected} » entendu « ${x.heard || '…'} »`).join(', ');
      steps.push({ step: 'pronunciation', ok: l.ok, summary: `voix ${i + 1} : ${l.skipped ? 'écoute impossible (whisper absent)'
        : `${l.matched}/${l.total} mots entendus comme écrits${l.ok ? '' : ` (${gaps} : ajoutez la prononciation dans le Brand kit › lexique)`}`}`,
        details: { gaps: l.gaps } });
      if (!vc.ok || !l.ok) return hold(id, steps);
      voiceFiles.push({ file, start: v.start, volume: 1, script: g.text });
    }
    await updateProject(id, { qaReport: { ok: true, steps, checkedAt: new Date().toISOString() } });

    // 2. Clips → normalised segments, then joined
    const segs: string[] = [];
    for (const [i, c] of t.clips.entries()) {
      const seg = path.join(tmp, `seg${i}.mp4`);
      const dur = c.type === 'image' ? c.duration : r2(c.out - c.in);
      const fadeV = t.fade && dur > 1 ? `,fade=t=in:st=0:d=0.3,fade=t=out:st=${r2(dur - 0.3)}:d=0.3` : '';
      const fadeA = t.fade && dur > 1 ? `,afade=t=in:st=0:d=0.3,afade=t=out:st=${r2(dur - 0.3)}:d=0.3` : '';
      const input = c.type === 'image' ? ['-loop', '1', '-t', String(dur), '-i', c.file] : ['-ss', String(c.in), '-t', String(dur), '-i', c.file];
      const audioSrc = c.type === 'video' && c.hasAudio ? '[0:a]' : '[1:a]';
      await ff([...input, '-f', 'lavfi', '-t', String(dur), '-i', 'anullsrc=r=44100:cl=stereo',
        '-filter_complex', `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,fps=30,format=yuv420p${fadeV}[v];` +
          `${audioSrc}aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,apad${fadeA}[a]`,
        '-map', '[v]', '-map', '[a]', '-t', String(dur), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
        '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2', '-threads', '4', seg]);
      segs.push(seg);
    }
    const list = path.join(tmp, 'list.txt');
    fs.writeFileSync(list, segs.map((s) => `file '${s}'`).join('\n'));
    const base = path.join(tmp, 'base.mp4');
    await ff(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', base]);
    const baseDur = await seconds(base);

    // 3. Length = clips, or longer if a voice runs past the end (last frame frozen)
    let total = baseDur;
    for (const v of voiceFiles) total = Math.max(total, v.start + (await seconds(v.file)) + 0.4);
    total = Math.min(r2(total), MAX_TIMELINE_SECONDS + 60);

    // 4. Captions from the AI voices (word timing), shifted to where each voice starts
    let vf = `[0:v]${total > baseDur + 0.05 ? `tpad=stop_mode=clone:stop_duration=${r2(total - baseDur)},` : ''}null`;
    if (t.captions !== 'none') {
      const blocks: string[] = [];
      for (const v of voiceFiles.filter((x) => x.script)) {
        const srt = `${v.file}.srt`;
        const d = await seconds(v.file);
        if (process.env.GROQ_API_KEY) await generateWordSRT(v.file, srt).catch(() => generateSRT(v.script!, srt, d));
        else generateSRT(v.script!, srt, d);
        blocks.push(...shiftSrt(fs.readFileSync(srt, 'utf8'), v.start));
      }
      if (blocks.length) {
        const merged = path.join(tmp, 'captions.srt');
        fs.writeFileSync(merged, blocks.map((b, i) => `${i + 1}\n${b}`).join('\n\n') + '\n');
        const ass = path.join(tmp, 'captions.ass');
        srtToAss(merged, ass, t.captions, W, H);
        vf += `,subtitles='${ass.replace(/'/g, "\\'").replace(/:/g, '\\:')}'`;
      }
    }
    // 5. Text overlays (text read from files: nothing typed by the user is interpreted by FFmpeg)
    for (const [i, tx] of t.texts.entries()) {
      if (tx.start >= total) continue;
      const size = Math.round(W * ({ s: 0.045, m: 0.065, l: 0.09 }[tx.size]));
      const file = path.join(tmp, `text${i}.txt`);
      fs.writeFileSync(file, wrap(tx.text, Math.max(8, Math.floor((W * 0.86) / (size * 0.56)))), 'utf8');
      const y = tx.pos === 'top' ? `${Math.round(H * 0.1)}` : tx.pos === 'bottom' ? `h-th-${Math.round(H * 0.24)}` : '(h-th)/2';
      vf += `,drawtext=fontfile=${FONT}:textfile=${file}:expansion=none:fontsize=${size}:fontcolor=0x${tx.color.slice(1)}:text_align=center:line_spacing=${Math.round(size * 0.25)}` +
        `:x=(w-tw)/2:y=${y}:borderw=${tx.box ? 0 : 3}:bordercolor=black@0.8${tx.box ? `:box=1:boxcolor=black@0.55:boxborderw=${Math.round(size * 0.35)}` : ''}` +
        `:enable='between(t,${tx.start},${Math.min(tx.end, total)})'`;
    }
    const brand = await getBrandKit(userId);
    const wm = (brand.watermark ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60);
    if (wm) {
      const wf = path.join(tmp, 'wm.txt'); fs.writeFileSync(wf, wm, 'utf8');
      vf += `,drawtext=fontfile=${FONT}:textfile=${wf}:expansion=none:fontcolor=white@0.85:fontsize=${Math.round(Math.min(W, H) * 0.035)}:x=w-tw-36:y=36:box=1:boxcolor=black@0.35:boxborderw=12`;
    }
    vf += '[v]';

    // 6. Sound: original × volume + voices at their start + looped music, limiter (no saturation)
    const inputs = ['-i', base];
    const parts = [`[0:a]volume=${t.originalVolume},apad[a0]`];
    voiceFiles.forEach((v, i) => {
      inputs.push('-i', v.file);
      const ms = Math.round(v.start * 1000);
      parts.push(`[${i + 1}:a]aresample=44100,aformat=channel_layouts=stereo,adelay=${ms}|${ms},volume=${v.volume}[a${i + 1}]`);
    });
    if (t.music) {
      inputs.push('-stream_loop', '-1', '-i', t.music.file);
      const k = voiceFiles.length + 1;
      parts.push(`[${k}:a]aresample=44100,aformat=channel_layouts=stereo,volume=${t.music.volume},afade=t=out:st=${Math.max(0, r2(total - 1.5))}:d=1.5[a${k}]`);
    }
    const n = parts.length;
    const af = `${parts.join(';')};${Array.from({ length: n }, (_, i) => `[a${i}]`).join('')}amix=inputs=${n}:duration=first:normalize=0,alimiter=limit=0.89[a]`;
    const out = path.join(OUTPUT_DIR, `render_${id}.mp4`);
    await ff([...inputs, '-filter_complex', `${vf};${af}`, '-map', '[v]', '-map', '[a]', '-t', String(total),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', '30',
      '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-threads', '4', out], 60 * 60_000);
    await updateProject(id, { duration: Math.round(total) });
    await finalizeRender(id, userId, out, { duration: total });     // thumbnail, quota, final check, approval
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function hold(id: string, steps: QaStep[]) {
  const bad = steps.filter((s) => !s.ok).map((s) => s.summary).join(' | ');
  await updateProject(id, { qaStatus: 'failed', qaReport: { ok: false, steps, checkedAt: new Date().toISOString() }, approvedAt: null,
    status: 'failed', error: `Contrôle qualité non passé / Quality check failed: ${bad}`.slice(0, 250) });
}

function wrap(text: string, perLine: number): string {
  return text.split('\n').map((para) => {
    const lines: string[] = []; let cur = '';
    for (const w of para.split(/\s+/)) {
      if ((cur + ' ' + w).trim().length > perLine && cur) { lines.push(cur); cur = w; } else cur = `${cur} ${w}`.trim();
    }
    if (cur) lines.push(cur);
    return lines.join('\n');
  }).join('\n');
}

const toSec = (s: string) => { const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(s); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4].padEnd(3, '0').slice(0, 3) / 1000 : 0; };
const fmt = (x: number) => { const ms = Math.round(x * 1000); const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`; };
/** SRT blocks (timing line + text, without the index) shifted by `by` seconds. */
function shiftSrt(srt: string, by: number): string[] {
  return srt.replace(/\r/g, '').split(/\n\n+/).flatMap((b) => {
    const lines = b.trim().split('\n');
    const ti = lines.findIndex((x) => x.includes('-->'));
    if (ti < 0) return [];
    const [a, z] = lines[ti].split('-->').map((x) => x.trim());
    return [`${fmt(toSec(a) + by)} --> ${fmt(toSec(z) + by)}\n${lines.slice(ti + 1).join('\n')}`];
  });
}
