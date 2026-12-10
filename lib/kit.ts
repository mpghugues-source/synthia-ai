import type { Project } from './projects';
import { getBrandKit } from './projects';
import { publishingKit, proofreadText, withTextEngine, LANG_NAMES } from './groq';
import { textEngineFor } from './ai/providers';
import { writeKit, renderKitThumbs, clampTitle, clampThumbText, cleanHashtags, safeAccent, type Kit, type KitPackage } from './packaging';

/** Publishing kit generation (titles, thumbnails, description, hashtags), shared by the Kit page and the AI assistant. */

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');

export function cleanPackages(list: unknown): KitPackage[] {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 3).map((p: Record<string, unknown>) => {
    const thumbnail = clampThumbText(str(p?.thumbnail, 80));
    let keyword = str(p?.keyword, 40).replace(/[\r\n<>]/g, '').trim();
    if (!keyword || !thumbnail.toLocaleUpperCase().includes(keyword.toLocaleUpperCase())) keyword = thumbnail.split(' ').sort((a, b) => b.length - a.length)[0] ?? '';
    return { title: clampTitle(str(p?.title, 200)), thumbnail, keyword, angle: str(p?.angle, 30) };
  }).filter((p) => p.title && p.thumbnail);
}

export interface KitOptions { lang?: unknown; engine?: unknown; subject?: unknown; accent?: unknown; platform?: unknown }

/** Throws subject_required | not_connected | ai_not_configured | ai_failed | thumbnail_failed. The video must be ready. */
export async function generateKit(userId: number, project: Project, b: KitOptions): Promise<Kit> {
  const lang = typeof b.lang === 'string' && LANG_NAMES[b.lang] ? b.lang : 'fr';
  const subject = str(b.subject, 2000).trim();
  const material = [project.title, project.script, subject].filter(Boolean).join('\n\n').trim();
  if (material.length < 15) throw new Error('subject_required');

  let engine;
  try { engine = await textEngineFor(userId, b.engine); } catch { throw new Error('not_connected'); }
  if (!engine && !process.env.GROQ_API_KEY) throw new Error('ai_not_configured');

  let packages: KitPackage[] = [];
  let description = '';
  let hashtags: string[] = [];
  let caption = '';
  try {
    const brand = await getBrandKit(userId);
    const platform = project.resolution === '1920x1080' ? 'YouTube' : 'YouTube Shorts, TikTok and Reels';
    const res = await withTextEngine(engine, () => publishingKit({ material, lang, platform: str(b.platform, 40) || platform, tone: brand.tone ?? undefined }));
    packages = cleanPackages(res.packages);
    description = str(res.description, 4500).replace(/[<>]/g, '').trim();
    hashtags = cleanHashtags(res.hashtags);
    caption = str(res.caption, 300).replace(/[<>]/g, '').trim();
  } catch (e) {
    console.error('[kit] ai', e);
    throw new Error('ai_failed');
  }
  if (!packages.length) throw new Error('ai_failed');

  // Proofread everything the audience will read (titles, thumbnail texts, description, caption) — one pass, line by line.
  try {
    const lines = [...packages.flatMap((p) => [p.title, p.thumbnail]), caption];
    const fixed = (await proofreadText(lines.join('\n'), lang)).text.split('\n');
    if (fixed.length === lines.length) {
      packages = packages.map((p, i) => ({ ...p, title: clampTitle(fixed[i * 2] || p.title), thumbnail: clampThumbText(fixed[i * 2 + 1] || p.thumbnail) }));
      caption = fixed[lines.length - 1] || caption;
      packages = cleanPackages(packages);
    }
    // paragraph by paragraph, so the blank lines between them survive
    if (description) {
      const paras = description.split(/\n\s*\n/);
      description = (await Promise.all(paras.map((x) => proofreadText(x.trim(), lang).then((f) => f.text.trim()).catch(() => x.trim()))))
        .filter(Boolean).join('\n\n');
    }
  } catch { /* proofreading is best effort: the user reviews the kit before applying it */ }

  const accent = safeAccent(b.accent);
  let thumbs;
  try {
    thumbs = await renderKitThumbs(project, packages, accent);
  } catch (e) {
    console.error('[kit] thumbs', e);
    throw new Error('thumbnail_failed');
  }
  const now = new Date().toISOString();
  const kit: Kit = { lang, packages, description, hashtags, caption, thumbs, accent, chosen: null, createdAt: now, updatedAt: now };
  writeKit(project.id, kit);
  return kit;
}

