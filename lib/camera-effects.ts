import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { v4 as uuidv4 } from 'uuid';
import { OUTPUT_DIR, UPLOAD_DIR } from './paths';
import { createProject, updateProject, countRender, getProject, type Project } from './projects';
import { registerVideo, probeVideo, incomingPath } from './media-import';

/**
 * Camera moves rendered locally with FFmpeg (no AI key, no extra cost), in the spirit of Higgsfield's camera
 * presets: an image or an existing Synthia video becomes a clip with a cinematic move (zoom, pan, tilt,
 * Ken Burns, crash zoom, handheld, beat pulse, vertigo). The result is a normal project: quality-checked,
 * approved by the creator, then published.
 *
 * Technique: the source is scaled to cover 2× the target frame, then `zoompan` (one output frame per input
 * frame, d=1) moves a virtual camera over it; `on` = output frame index, P = on/N = progress 0→1, E = eased progress.
 */

const run = promisify(execFile);

export type CameraEffect = 'zoom_in' | 'zoom_out' | 'pan_left' | 'pan_right' | 'tilt_up' | 'tilt_down'
  | 'ken_burns' | 'crash_zoom' | 'handheld' | 'pulse' | 'vertigo';
export const CAMERA_EFFECTS: CameraEffect[] = ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'tilt_up', 'tilt_down',
  'ken_burns', 'crash_zoom', 'handheld', 'pulse', 'vertigo'];
export type Aspect = '9:16' | '16:9' | '1:1';
const SIZES: Record<Aspect, [number, number]> = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1080, 1080] };
const FPS = 30;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_VIDEO_SECONDS = 60;

/** zoompan expressions for one effect; `strength` 0.5–2 scales the amplitude. */
export function effectExpr(effect: CameraEffect, frames: number, strength = 1): { z: string; x: string; y: string } {
  const s = Math.min(2, Math.max(0.5, strength));
  const N = Math.max(1, frames - 1);
  const P = `min(1,on/${N})`;
  const E = `((1-cos(PI*${P}))/2)`;                      // ease in-out
  const cx = 'iw/2-iw/zoom/2'; const cy = 'ih/2-ih/zoom/2';
  const freeX = '(iw-iw/zoom)'; const freeY = '(ih-ih/zoom)';
  const k = (v: number) => (v * s).toFixed(4);
  switch (effect) {
    case 'zoom_in': return { z: `1+${k(0.3)}*${E}`, x: cx, y: cy };
    case 'zoom_out': return { z: `1+${k(0.3)}*(1-${E})`, x: cx, y: cy };
    case 'pan_left': return { z: `${1 + 0.18 * s}`, x: `${freeX}*(1-${E})`, y: cy };
    case 'pan_right': return { z: `${1 + 0.18 * s}`, x: `${freeX}*${E}`, y: cy };
    case 'tilt_up': return { z: `${1 + 0.18 * s}`, x: cx, y: `${freeY}*(1-${E})` };
    case 'tilt_down': return { z: `${1 + 0.18 * s}`, x: cx, y: `${freeY}*${E}` };
    case 'ken_burns': return { z: `1+${k(0.22)}*${E}`, x: `${freeX}*(0.2+0.6*${E})`, y: `${freeY}*(0.7-0.4*${E})` };
    case 'crash_zoom': {
      // fast punch-in during the first 0.4 s (ease-out), then a slow creep
      const F = Math.round(0.4 * FPS);
      const q = `min(1,on/${F})`;
      return { z: `if(lt(on,${F}),1+${k(0.45)}*(1-pow(1-${q},3)),1+${k(0.45)}+${k(0.05)}*${P})`, x: cx, y: cy };
    }
    case 'handheld': {
      // sum of incommensurate sines: organic, non-repeating micro-shake
      const a = k(0.012);
      return {
        z: `${1 + 0.08 * s}`,
        x: `${cx}+iw*${a}*(sin(on*0.23)+0.6*sin(on*0.071+1.3)+0.3*sin(on*0.53))`,
        y: `${cy}+ih*${a}*(sin(on*0.19+0.7)+0.6*sin(on*0.083)+0.3*sin(on*0.47+2.1))`,
      };
    }
    case 'pulse': {
      // beat at 120 BPM: quick punch on each beat that decays
      const beat = FPS / 2;
      return { z: `1+${k(0.07)}*exp(-6*mod(on,${beat})/${beat})`, x: cx, y: cy };
    }
    case 'vertigo':
      // "dolly zoom" feel: slow push with a counter-breathing pull, slightly off-centre
      return { z: `1+${k(0.35)}*${E}-${k(0.06)}*sin(PI*${P})`, x: `${cx}+iw*${k(0.01)}*sin(2*PI*${P})`, y: cy };
  }
}

function filterFor(effect: CameraEffect, aspect: Aspect, frames: number, strength: number): string {
  const [w, h] = SIZES[aspect];
  const { z, x, y } = effectExpr(effect, frames, strength);
  const q = (e: string) => `'${e}'`;
  return [
    `fps=${FPS}`,
    `scale=${w * 2}:${h * 2}:force_original_aspect_ratio=increase:flags=lanczos`,
    `crop=${w * 2}:${h * 2}`,
    `zoompan=z=${q(z)}:x=${q(x)}:y=${q(y)}:d=1:s=${w}x${h}:fps=${FPS}`,
    'setsar=1', 'format=yuv420p',
  ].join(',');
}

/** Render the effect to `out` (H.264 + AAC). Image → silent track; video → its own sound is kept. */
export async function renderCameraEffect(input: { file: string; kind: 'image' | 'video' }, out: string,
  o: { effect: CameraEffect; aspect: Aspect; duration: number; strength?: number }): Promise<void> {
  let duration = o.duration;
  let hasAudio = false;
  if (input.kind === 'video') {
    const info = await probeVideo(input.file);
    duration = Math.min(info.duration, MAX_VIDEO_SECONDS);
    hasAudio = info.hasAudio;
  }
  duration = Math.min(MAX_VIDEO_SECONDS, Math.max(2, duration));
  const frames = Math.round(duration * FPS);
  const args = ['-y', '-loglevel', 'error'];
  if (input.kind === 'image') args.push('-loop', '1', '-framerate', String(FPS), '-t', duration.toFixed(2), '-i', input.file);
  else args.push('-t', duration.toFixed(2), '-i', input.file);
  if (!hasAudio) args.push('-f', 'lavfi', '-t', duration.toFixed(2), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
  args.push('-filter:v', filterFor(o.effect, o.aspect, frames, o.strength ?? 1),
    '-map', '0:v:0', '-map', hasAudio ? '0:a:0' : '1:a:0',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', '-threads', '4', '-f', 'mp4', out);
  await run('ffmpeg', args, { timeout: 30 * 60_000 });
}

/** Real image signature: JPEG, PNG or WebP. */
export function imageExt(buf: Buffer): 'jpg' | 'png' | 'webp' | null {
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

/** Save an uploaded image after checking its real signature; returns its path in UPLOAD_DIR. */
export function saveImage(buf: Buffer): string {
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('too_large');
  const ext = imageExt(buf);
  if (!ext) throw new Error('not_an_image');
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const p = path.join(UPLOAD_DIR, `cam_${uuidv4()}.${ext}`);
  fs.writeFileSync(p, buf);
  return p;
}

let running = 0;
const MAX_PARALLEL = 2;                                  // 6 vCPU, no GPU: keep the app responsive
const waiting: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL) await new Promise<void>((r) => waiting.push(r));
  running++;
  try { return await fn(); } finally { running--; waiting.shift()?.(); }
}

/**
 * Start a camera-effect render in the background; returns the new project id right away.
 * Source: an uploaded image (path from saveImage) or one of the user's ready videos (sourceProject).
 */
export async function startCameraEffect(userId: number, src: { imagePath?: string; sourceProject?: Project },
  o: { effect: CameraEffect; aspect: Aspect; duration: number; strength?: number; title?: string | null }): Promise<string> {
  const id = uuidv4();
  const sp = src.sourceProject;
  await createProject({ id, userId, mode: 'generated', title: (o.title || sp?.title || null)?.slice(0, 255) ?? null,
    script: sp?.script ?? null, hashtags: sp?.hashtags ?? [], resolution: SIZES[o.aspect].join('x'),
    duration: Math.round(o.duration), source: `camera:${o.effect}`.slice(0, 40) });
  await updateProject(id, { status: 'rendering' });
  void slot(async () => {
    const tmp = incomingPath();
    try {
      const input = src.imagePath ? { file: src.imagePath, kind: 'image' as const }
        : { file: path.join(OUTPUT_DIR, path.basename(sp?.outputFile ?? '')), kind: 'video' as const };
      if (!fs.existsSync(input.file)) throw new Error('source_missing');
      await renderCameraEffect(input, tmp, o);
      await registerVideo(userId, tmp, { projectId: id });
      await countRender(id, userId).catch(() => {});
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      await updateProject(id, { status: 'failed', error: `camera: ${(e as Error).message}`.slice(0, 250) }).catch(() => {});
    } finally {
      if (src.imagePath) fs.rmSync(src.imagePath, { force: true });
    }
  });
  return id;
}

export async function ownReadyVideo(userId: number, projectId: unknown): Promise<Project | null> {
  if (typeof projectId !== 'string') return null;
  const p = await getProject(projectId, userId);
  return p && p.status === 'ready' && p.outputFile ? p : null;
}

/** Uploaded picture → small JPEG data URI (≤ 1280 px) for image-to-video models. */
export async function imageToDataUri(buf: Buffer): Promise<string> {
  const src = saveImage(buf);
  const out = `${src}.jpg`;
  try {
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', src, '-frames:v', '1',
      '-vf', "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease", '-q:v', '3', out], { timeout: 60_000 });
    return `data:image/jpeg;base64,${fs.readFileSync(out).toString('base64')}`;
  } finally {
    fs.rmSync(src, { force: true }); fs.rmSync(out, { force: true });
  }
}
