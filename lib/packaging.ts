import path from 'path';
import fs from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import sharp, { type OverlayOptions } from 'sharp';
import { OUTPUT_DIR } from './paths';
import { probeVideo } from './media-import';
import type { Project } from './projects';

const run = promisify(execFile);

/**
 * Publishing kit of a video: 3 title + thumbnail pairs (A/B test), description, hashtags, caption.
 * Thumbnails: kit_<id>_h<n>.jpg (YouTube 1280x720) and kit_<id>_v<n>.jpg (Shorts / TikTok / Reels cover 1080x1920).
 * The kit is kept next to the video in output/kit_<id>.json (deleted with the project, like every file holding its id).
 */
export interface KitPackage { title: string; thumbnail: string; keyword: string; angle: string }
export interface Kit {
  lang: string;
  packages: KitPackage[];
  description: string;
  hashtags: string[];
  caption: string;
  thumbs: { h: string; v: string }[];
  accent?: string;                  // band colour of layout 2, reused when a thumbnail is redrawn
  chosen: number | null;            // package applied to the project (title + thumbnail), null = not applied yet
  createdAt: string;
  updatedAt: string;
}

const FONT_BOLD = path.join(process.cwd(), 'assets', 'fonts', 'Poppins-ExtraBold.ttf');
const FONT_SEMI = path.join(process.cwd(), 'assets', 'fonts', 'Poppins-SemiBold.ttf');
const YELLOW = '#FFD400';
export const KIT_FILE_RE = /^kit_([A-Za-z0-9-]{8,64})_([hv])([1-3])\.jpg$/;

export const kitPath = (projectId: string) => path.join(OUTPUT_DIR, `kit_${projectId}.json`);

export function readKit(projectId: string): Kit | null {
  try { return JSON.parse(fs.readFileSync(kitPath(projectId), 'utf8')) as Kit; } catch { return null; }
}

export function writeKit(projectId: string, kit: Kit): void {
  const tmp = `${kitPath(projectId)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(kit));
  fs.renameSync(tmp, kitPath(projectId));
}

// ── Text clean-up (what the AI returns is never trusted as-is) ──────────────────

/** Cut at a word boundary so a title never ends mid-word. */
export function clampTitle(s: string, max = 70): string {
  const t = s.replace(/[\r\n<>]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^["«“]|["»”]$/g, '').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max + 1);
  const i = cut.lastIndexOf(' ');
  return (i > max * 0.6 ? cut.slice(0, i) : t.slice(0, max)).replace(/[\s,;:–-]+$/, '');
}

export function clampThumbText(s: string): string {
  return s.replace(/[\r\n<>#]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 5).join(' ').slice(0, 40);
}

export function cleanHashtags(list: unknown, max = 15): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of list) {
    const tag = `#${String(h).replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '')}`.slice(0, 60);
    if (tag.length < 3 || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
    if (out.length >= max) break;
  }
  return out;
}

// ── Images ──────────────────────────────────────────────────────────────────────

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Pango markup: the keyword in yellow (or on a yellow highlight), the rest in `color`. */
/** Break 2–5 words into balanced lines (no lone short word on its own line). */
export function balanceLines(text: string): string {
  const w = text.trim().split(/\s+/).filter(Boolean);
  const n = w.length <= 2 ? 1 : w.length <= 4 ? 2 : 3;
  if (n === 1) return w.join(' ');
  let best: string[] = [w.join(' ')];
  let bestScore = Infinity;
  const tryCuts = (cuts: number[]) => {
    const lines: string[] = [];
    let prev = 0;
    for (const c of [...cuts, w.length]) { lines.push(w.slice(prev, c).join(' ')); prev = c; }
    if (lines.some((l) => !l)) return;
    const score = Math.max(...lines.map((l) => l.length));
    if (score < bestScore) { bestScore = score; best = lines; }
  };
  for (let a = 1; a < w.length; a++) {
    if (n === 2) tryCuts([a]);
    else for (let b = a + 1; b < w.length; b++) tryCuts([a, b]);
  }
  return best.join('\n');
}

function markup(text: string, keyword: string, color: string, highlight = false): string {
  const up = balanceLines(text.toLocaleUpperCase());
  const key = keyword.trim().toLocaleUpperCase();
  const i = key ? up.indexOf(key) : -1;
  const span = (t: string, c: string) => (t ? `<span foreground="${c}">${esc(t)}</span>` : '');
  if (i < 0) return span(up, color);
  const hi = highlight
    ? `<span foreground="#111111" background="${YELLOW}"> ${esc(up.slice(i, i + key.length))} </span>`
    : span(up.slice(i, i + key.length), YELLOW);
  return span(up.slice(0, i), color) + hi + span(up.slice(i + key.length), color);
}

/** Text rendered with Poppins, auto-fitted inside w x h, plus a soft black shadow for readability on any frame. */
async function textLayer(markupText: string, w: number, h: number, align: 'left' | 'centre', opts: { shadow?: boolean; bold?: boolean } = {}) {
  const font = opts.bold === false ? 'Poppins SemiBold' : 'Poppins ExtraBold';
  const fontfile = opts.bold === false ? FONT_SEMI : FONT_BOLD;
  const txt = await sharp({ text: { text: markupText, font, fontfile, width: w, height: h, rgba: true, align, spacing: -8, wrap: 'none' } })
    .png().toBuffer({ resolveWithObject: true });
  const layers: OverlayOptions[] = [];
  if (opts.shadow !== false) {
    const plain = markupText.replace(/foreground="[^"]+"/g, 'foreground="#000000"').replace(/background="[^"]+"/g, '');
    const sh = await sharp({ text: { text: plain, font, fontfile, width: w, height: h, rgba: true, align, spacing: -8, wrap: 'none' } })
      .extend({ top: 24, bottom: 24, left: 24, right: 24, background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .blur(9).png().toBuffer();
    layers.push({ input: sh, left: -24 + 4, top: -24 + 6, blend: 'over' });
  }
  layers.push({ input: txt.data, left: 0, top: 0 });
  return { layers, width: txt.info.width, height: txt.info.height };
}

/** Grab a sharp, representative frame around `at` seconds (ffmpeg's thumbnail filter skips blurry/black frames). */
async function grabFrame(video: string, at: number, out: string): Promise<void> {
  await run('ffmpeg', ['-y', '-v', 'error', '-ss', at.toFixed(2), '-i', video, '-vf', 'thumbnail=25', '-frames:v', '1', '-q:v', '2', out],
    { timeout: 60_000 });
  if (!fs.existsSync(out)) throw new Error('frame_failed');
}

/** The frame filling W x H: cropped if it has the same orientation, else contained over a blurred copy of itself. */
async function background(frame: string, W: number, H: number, darken = 0.0, blur = 0): Promise<Buffer> {
  const meta = await sharp(frame).metadata();
  const srcPortrait = (meta.height ?? 1) > (meta.width ?? 1);
  const dstPortrait = H > W;
  let img: Buffer;
  if (srcPortrait === dstPortrait) {
    img = await sharp(frame).resize(W, H, { fit: 'cover', position: sharp.strategy.attention }).toBuffer();
  } else {
    const blurred = await sharp(frame).resize(W, H, { fit: 'cover' }).blur(28).modulate({ brightness: 0.55 }).toBuffer();
    const fg = await sharp(frame).resize(W, H, { fit: 'inside' }).toBuffer({ resolveWithObject: true });
    // horizontal kit from a vertical video: put the frame on the right, text goes on the left
    const left = dstPortrait ? Math.round((W - fg.info.width) / 2) : W - fg.info.width - Math.round(W * 0.04);
    const top = Math.round((H - fg.info.height) / 2);
    img = await sharp(blurred).composite([{ input: fg.data, left, top }]).toBuffer();
  }
  // Videos with burned-in subtitles: blur them away, a thumbnail must show one message only.
  if (blur > 0) img = await sharp(img).blur(blur).toBuffer();
  if (darken > 0) img = await sharp(img).modulate({ brightness: 1 - darken }).toBuffer();
  return img;
}

const svg = (W: number, H: number, body: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${body}</svg>`);

/**
 * 3 layouts, each readable at 168 px wide (YouTube search on a phone):
 *  1 "classic": dark gradient on the left, big white text, keyword in yellow.
 *  2 "band":    a coloured band at the top with the text, frame untouched below.
 *  3 "impact":  darkened frame, huge centred text, keyword on a yellow highlight.
 * The duration badge zone (bottom right on YouTube) and the TikTok/Shorts UI zones stay free.
 */
async function composeThumb(frame: string, out: string, pkg: KitPackage, variant: number, vertical: boolean, accent: string, captions: boolean): Promise<void> {
  const W = vertical ? 1080 : 1280;
  const H = vertical ? 1920 : 720;
  const blur = captions ? (vertical ? 16 : 12) : 0;
  const words = pkg.thumbnail;
  const comp: OverlayOptions[] = [];
  let bg: Buffer;

  if (variant === 1) {
    bg = await background(frame, W, H, captions ? 0.15 : 0, blur);
    comp.push({
      input: vertical
        ? svg(W, H, `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0.25" stop-color="#000" stop-opacity="0"/><stop offset="0.45" stop-color="#000" stop-opacity="0.65"/><stop offset="0.7" stop-color="#000" stop-opacity="0"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/>`)
        : svg(W, H, `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#000" stop-opacity="0.85"/><stop offset="0.62" stop-color="#000" stop-opacity="0"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/>`),
    });
    const box = vertical ? { x: 80, y: 640, w: 920, h: 420 } : { x: 56, y: 60, w: 760, h: 500 };
    const t = await textLayer(markup(words, pkg.keyword, '#FFFFFF'), box.w, box.h, vertical ? 'centre' : 'left');
    const top = box.y + Math.round((box.h - t.height) / 2);
    const left = vertical ? Math.round((W - t.width) / 2) : box.x;
    for (const l of t.layers) comp.push({ ...l, left: (l.left ?? 0) + left, top: (l.top ?? 0) + top });
  } else if (variant === 2) {
    bg = await background(frame, W, H, captions ? 0.1 : 0, blur);
    const bandH = vertical ? 560 : 280;
    const bandY = vertical ? 300 : 0;              // vertical: below the TikTok/Shorts top bar
    comp.push({ input: svg(W, H, `<rect x="0" y="${bandY}" width="${W}" height="${bandH}" fill="${accent}"/><rect x="0" y="${bandY + bandH}" width="${W}" height="10" fill="${YELLOW}"/>`) });
    const pad = vertical ? 70 : 50;
    const t = await textLayer(markup(words, pkg.keyword, '#FFFFFF'), W - pad * 2, bandH - (vertical ? 140 : 80), 'centre', { shadow: false });
    comp.push(...t.layers.map((l) => ({ ...l, left: Math.round((W - t.width) / 2), top: bandY + Math.round((bandH - t.height) / 2) })));
  } else {
    bg = await background(frame, W, H, 0.45, Math.max(blur, 6));
    const box = vertical ? { w: 860, h: 640, y: 600 } : { w: 1040, h: 470, y: 90 };
    const t = await textLayer(markup(words, pkg.keyword, '#FFFFFF', true), box.w, box.h, 'centre');
    const left = Math.round((W - t.width) / 2);
    const top = box.y + Math.round((box.h - t.height) / 2);
    for (const l of t.layers) comp.push({ ...l, left: (l.left ?? 0) + left, top: (l.top ?? 0) + top });
  }
  // YouTube refuses thumbnails over 2 MB: lower the quality until it fits.
  for (const q of [88, 80, 70, 60]) {
    await sharp(bg).composite(comp).jpeg({ quality: q, mozjpeg: true }).toFile(out);
    if (fs.statSync(out).size < 1_900_000) break;
  }
}

const ACCENT_RE = /^#[0-9a-f]{6}$/i;
export const safeAccent = (c: unknown, fallback = '#7C3AED') => (typeof c === 'string' && ACCENT_RE.test(c) ? c : fallback);

/** Synthia burns subtitles into these renders (a frame of them shows a caption line). */
export const hasBurnedCaptions = (p: Project) => ['ai', 'manual', 'narration', 'voiceover'].includes(p.mode);

/** Render the 3 x 2 thumbnails of a kit from 3 different moments of the video. */
export async function renderKitThumbs(project: Project, packages: KitPackage[], accent: string): Promise<{ h: string; v: string }[]> {
  const video = path.join(OUTPUT_DIR, path.basename(project.outputFile ?? ''));
  if (!project.outputFile || !fs.existsSync(video)) throw new Error('video_missing');
  const info = await probeVideo(video);
  const d = Math.max(1, info.duration);
  const moments = [0.3, 0.55, 0.15].map((r) => Math.min(Math.max(0.5, d * r), Math.max(0, d - 1.5)));
  const thumbs: { h: string; v: string }[] = [];
  for (let i = 0; i < packages.length && i < 3; i++) {
    const frame = path.join(OUTPUT_DIR, `kitframe_${project.id}_${i + 1}.jpg`);
    try {
      await grabFrame(video, moments[i], frame);
      const h = `kit_${project.id}_h${i + 1}.jpg`;
      const v = `kit_${project.id}_v${i + 1}.jpg`;
      await composeThumb(frame, path.join(OUTPUT_DIR, h), packages[i], i + 1, false, accent, hasBurnedCaptions(project));
      await composeThumb(frame, path.join(OUTPUT_DIR, v), packages[i], i + 1, true, accent, hasBurnedCaptions(project));
      thumbs.push({ h, v });
    } finally {
      fs.rmSync(frame, { force: true });
    }
  }
  return thumbs;
}

/** Re-render one package's pair after the user edited its thumbnail text. */
export async function rerenderKitThumb(project: Project, pkg: KitPackage, index: number, accent: string): Promise<void> {
  const video = path.join(OUTPUT_DIR, path.basename(project.outputFile ?? ''));
  if (!project.outputFile || !fs.existsSync(video)) throw new Error('video_missing');
  const info = await probeVideo(video);
  const d = Math.max(1, info.duration);
  const at = Math.min(Math.max(0.5, d * [0.3, 0.55, 0.15][index]), Math.max(0, d - 1.5));
  const frame = path.join(OUTPUT_DIR, `kitframe_${project.id}_${index + 1}.jpg`);
  try {
    await grabFrame(video, at, frame);
    await composeThumb(frame, path.join(OUTPUT_DIR, `kit_${project.id}_h${index + 1}.jpg`), pkg, index + 1, false, accent, hasBurnedCaptions(project));
    await composeThumb(frame, path.join(OUTPUT_DIR, `kit_${project.id}_v${index + 1}.jpg`), pkg, index + 1, true, accent, hasBurnedCaptions(project));
  } finally {
    fs.rmSync(frame, { force: true });
  }
}

/** Chosen thumbnail as the project's poster (library) — in the video's own orientation. */
export async function applyKitPoster(project: Project, index: number): Promise<string> {
  const vertical = project.resolution !== '1920x1080';
  const src = path.join(OUTPUT_DIR, `kit_${project.id}_${vertical ? 'v' : 'h'}${index + 1}.jpg`);
  const thumb = `thumb_${project.id}.jpg`;
  await sharp(src).resize(vertical ? 540 : 640).jpeg({ quality: 82 }).toFile(path.join(OUTPUT_DIR, `${thumb}.tmp`));
  fs.renameSync(path.join(OUTPUT_DIR, `${thumb}.tmp`), path.join(OUTPUT_DIR, thumb));
  return thumb;
}

/** File of the applied YouTube thumbnail (16:9), if the user applied a package. */
export function appliedYoutubeThumb(projectId: string): string | null {
  const kit = readKit(projectId);
  if (!kit || kit.chosen === null) return null;
  const f = path.join(OUTPUT_DIR, `kit_${projectId}_h${kit.chosen + 1}.jpg`);
  return fs.existsSync(f) ? f : null;
}

// ── Channel art: profile picture + banners ──────────────────────────────────────

export type ChannelArtKind = 'avatar' | 'youtube' | 'x' | 'facebook';
export const CHANNEL_ART: Record<ChannelArtKind, { w: number; h: number; safe: { w: number; h: number } }> = {
  avatar: { w: 800, h: 800, safe: { w: 520, h: 520 } },          // shown as a circle everywhere
  youtube: { w: 2560, h: 1440, safe: { w: 1546, h: 423 } },      // only the centre is visible on every device
  x: { w: 1500, h: 500, safe: { w: 1100, h: 300 } },             // the profile picture covers the bottom left
  facebook: { w: 1640, h: 624, safe: { w: 1200, h: 380 } },      // phones crop the sides
};
export const channelArtFile = (userId: number, kind: ChannelArtKind) => path.join(OUTPUT_DIR, `channel_${userId}_${kind}.jpg`);

function shade(hex: string, f: number): string {
  const n = parseInt(hex.slice(1), 16);
  const c = [n >> 16, (n >> 8) & 255, n & 255].map((v) => Math.max(0, Math.min(255, Math.round(f < 0 ? v * (1 + f) : v + (255 - v) * f))));
  return `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export function initials(name: string): string {
  const w = name.replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (!w.length) return 'S';
  return (w.length === 1 ? w[0].slice(0, 2) : w[0][0] + w[1][0]).toLocaleUpperCase();
}

/**
 * Profile picture + banners from the channel name, a tagline and the brand colour. Optional background frame
 * (a moment of one of the user's videos), darkened under the colour so the text stays readable.
 */
export async function renderChannelArt(userId: number, p: { name: string; tagline: string; accent: string; frame?: string | null }): Promise<ChannelArtKind[]> {
  const done: ChannelArtKind[] = [];
  const dark = shade(p.accent, -0.65);
  for (const kind of Object.keys(CHANNEL_ART) as ChannelArtKind[]) {
    const { w: W, h: H, safe } = CHANNEL_ART[kind];
    let base = sharp({ create: { width: W, height: H, channels: 3, background: dark } }).png();
    if (p.frame) base = sharp(await sharp(p.frame).resize(W, H, { fit: 'cover' }).blur(kind === 'avatar' ? 24 : 26).modulate({ brightness: 0.6 }).png().toBuffer());
    const comp: OverlayOptions[] = [{
      input: svg(W, H, `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${p.accent}" stop-opacity="${p.frame ? 0.78 : 1}"/><stop offset="1" stop-color="${dark}" stop-opacity="${p.frame ? 0.88 : 1}"/></linearGradient></defs>` +
        `<rect width="100%" height="100%" fill="url(#g)"/>` +
        `<circle cx="${W * 0.88}" cy="${H * 0.12}" r="${Math.min(W, H) * 0.32}" fill="#ffffff" fill-opacity="0.06"/>` +
        `<circle cx="${W * 0.1}" cy="${H * 0.95}" r="${Math.min(W, H) * 0.25}" fill="${YELLOW}" fill-opacity="0.08"/>`),
    }];
    if (kind === 'avatar') {
      const t = await textLayer(`<span foreground="#FFFFFF">${esc(initials(p.name))}</span>`, safe.w, Math.round(safe.h * 0.62), 'centre');
      comp.push(...t.layers.map((l) => ({ ...l, left: (l.left ?? 0) + Math.round((W - t.width) / 2), top: (l.top ?? 0) + Math.round((H - t.height) / 2) })));
      comp.push({ input: svg(W, H, `<rect x="${W * 0.36}" y="${H * 0.74}" width="${W * 0.28}" height="${H * 0.025}" rx="${H * 0.0125}" fill="${YELLOW}"/>`) });
    } else {
      const nameH = Math.round(safe.h * (p.tagline ? 0.58 : 0.8));
      const name = await textLayer(`<span foreground="#FFFFFF">${esc(p.name.toLocaleUpperCase())}</span>`, safe.w, nameH, 'centre');
      const tag = p.tagline
        ? await textLayer(`<span foreground="${YELLOW}">${esc(p.tagline)}</span>`, safe.w, Math.round(safe.h * 0.24), 'centre', { bold: false })
        : null;
      const gap = Math.round(safe.h * 0.1);
      const total = name.height + (tag ? gap + tag.height : 0);
      // X: keep clear of the profile picture (bottom left) by shifting the block slightly right
      const cx = kind === 'x' ? W * 0.56 : W / 2;
      const top = Math.round((H - total) / 2);
      comp.push(...name.layers.map((l) => ({ ...l, left: (l.left ?? 0) + Math.round(cx - name.width / 2), top: (l.top ?? 0) + top })));
      if (tag) comp.push(...tag.layers.map((l) => ({ ...l, left: (l.left ?? 0) + Math.round(cx - tag.width / 2), top: (l.top ?? 0) + top + name.height + gap })));
    }
    const out = channelArtFile(userId, kind);
    await sharp(await base.toBuffer()).composite(comp).jpeg({ quality: 90, mozjpeg: true }).toFile(`${out}.tmp`);
    fs.renameSync(`${out}.tmp`, out);
    done.push(kind);
  }
  return done;
}

/** A frame of one of the user's ready videos, for the channel art background. Caller deletes it. */
export async function frameOf(project: Project): Promise<string | null> {
  if (!project.outputFile) return null;
  const video = path.join(OUTPUT_DIR, path.basename(project.outputFile));
  if (!fs.existsSync(video)) return null;
  const info = await probeVideo(video);
  const out = path.join(OUTPUT_DIR, `kitframe_${project.id}_art.jpg`);
  await grabFrame(video, Math.max(0.5, info.duration * 0.4), out);
  return out;
}
