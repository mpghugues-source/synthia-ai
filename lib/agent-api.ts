import type { SessionUser } from './session';
import { listProjects, getProject, updateProject, getBrandKit, hasQuota, type Project } from './projects';
import { publishProject, sanitizePlatforms, sanitizeOptions, connectedPlatforms } from './publish';
import { importFromUrl } from './media-import';
import { startGeneration } from './ai/video-jobs';
import { CAMERA_EFFECTS, startCameraEffect, ownReadyVideo, type CameraEffect } from './camera-effects';
import { listConnections, textEngineFor, VIDEO_PROVIDERS, PROVIDERS, type Provider } from './ai/providers';
import { viralTool, generateScriptGroq, withTextEngine, LANG_NAMES, type ViralTool } from './groq';
import { startNarration } from './narration-pipeline';
import { generateKit } from './kit';
import { APP_URL } from './social/accounts';
import { rateLimit } from './rate-limit';

/**
 * What an external AI (Claude Code, ChatGPT, Gemini CLI, Cursor… through MCP or the REST API v1) can do
 * for a user. Every call is scoped to that user, exactly like the dashboard.
 */

export class AgentError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); }
}

export function videoSummary(p: Project) {
  return {
    id: p.id, title: p.title, status: p.status, origin: p.mode, source: p.source, duration: p.duration,
    qualityCheck: p.qaStatus, approved: Boolean(p.approvedAt), qaReport: p.qaReport,
    resolution: p.resolution, error: p.error, publishStatus: p.publishStatus, scheduledAt: p.scheduledAt,
    platforms: p.platforms, publishResults: p.publishResults, createdAt: p.createdAt,
    libraryUrl: `${APP_URL}/fr/dashboard/library`,
  };
}

export async function agentListVideos(u: SessionUser, limit = 20) {
  return (await listProjects(u.id, { limit: Math.min(Math.max(limit, 1), 100) })).map(videoSummary);
}

export async function agentGetVideo(u: SessionUser, id: string) {
  const p = typeof id === 'string' ? await getProject(id, u.id) : null;
  if (!p) throw new AgentError('not_found', 'Video not found', 404);
  return videoSummary(p);
}

export async function agentAccounts(u: SessionUser) {
  const [social, ai] = await Promise.all([connectedPlatforms(u.id), listConnections(u.id)]);
  return {
    social, // which networks can be published to
    // several keys per provider are possible: engine "openai" = default key (with failover), "openai:<id>" = that key first
    ai: ai.map((c) => ({ id: c.id, provider: c.provider, name: c.label, isDefault: c.isDefault, engine: `${c.provider}:${c.id}`,
      textModel: c.textModel, videoModel: c.videoModel })),
    videoProviders: [...new Set(ai.filter((c) => VIDEO_PROVIDERS.includes(c.provider) && c.videoModel).map((c) => c.provider))],
    connectMoreAt: `${APP_URL}/fr/dashboard/integrations`,
  };
}

export async function agentImportUrl(u: SessionUser, a: { url?: unknown; title?: unknown; description?: unknown; hashtags?: unknown; source?: unknown }) {
  if (!rateLimit(`import:${u.id}`, 30, 60 * 60_000)) throw new AgentError('rate_limited', 'Too many imports, retry later', 429);
  if (typeof a.url !== 'string') throw new AgentError('bad_request', 'url (https) is required');
  try {
    const id = await importFromUrl(u.id, a.url, {
      title: typeof a.title === 'string' ? a.title : null, description: typeof a.description === 'string' ? a.description : null,
      hashtags: Array.isArray(a.hashtags) ? a.hashtags.filter((h): h is string => typeof h === 'string') : [],
      source: typeof a.source === 'string' ? a.source.slice(0, 40) : 'url',
    });
    return { id, status: 'rendering', note: 'Downloading and checking the video; poll get_video until status is "ready".' };
  } catch (e) {
    throw new AgentError((e as Error).message, `Import refused: ${(e as Error).message}`);
  }
}

export async function agentGenerate(u: SessionUser, a: { provider?: unknown; prompt?: unknown; aspect?: unknown; duration?: unknown; model?: unknown; title?: unknown; connectionId?: unknown },
  imageDataUri?: string) {
  if (!rateLimit(`gen:${u.id}`, 20, 60 * 60_000)) throw new AgentError('rate_limited', 'Too many generations, retry later', 429);
  const provider = a.provider as Provider;
  if (!PROVIDERS.includes(provider) || !VIDEO_PROVIDERS.includes(provider)) throw new AgentError('bad_request', `provider must be one of ${VIDEO_PROVIDERS.join(', ')}`);
  if (typeof a.prompt !== 'string' || a.prompt.trim().length < 5) throw new AgentError('bad_request', 'prompt is required');
  const aspect = a.aspect === '16:9' || a.aspect === '1:1' ? a.aspect : '9:16';
  const duration = Math.min(30, Math.max(3, Number(a.duration) || 5));
  try {
    const id = await startGeneration(u.id, provider, { prompt: a.prompt.trim(), aspect, duration,
      model: typeof a.model === 'string' ? a.model : undefined, title: typeof a.title === 'string' ? a.title : undefined, imageDataUri,
      connectionId: Number.isInteger(Number(a.connectionId)) && Number(a.connectionId) > 0 ? Number(a.connectionId) : undefined });
    return { id, status: 'rendering', note: 'The AI is generating the video (usually 1 to 10 minutes); poll get_video.' };
  } catch (e) {
    const m = (e as Error).message;
    if (m === 'not_connected') throw new AgentError(m, `Connect your ${provider} API key first: ${APP_URL}/fr/dashboard/integrations`, 409);
    if (m === 'invalid_key') throw new AgentError(m, `Every ${provider} key was refused; add a valid key in Synthia`, 409);
    if (m === 'image_needs_replicate') throw new AgentError(m, 'Image → video: use Replicate (for example the Kling model kwaivgi/kling-v2.1)', 400);
    if (m === 'model_without_image_input') throw new AgentError(m, 'This model does not accept a starting image; pick an image-to-video model (for example kwaivgi/kling-v2.1)', 400);
    throw new AgentError('provider_error', m.slice(0, 300), 502);
  }
}

export async function agentCameraEffect(u: SessionUser, a: { videoId?: unknown; effect?: unknown; aspect?: unknown; strength?: unknown; title?: unknown }) {
  if (!rateLimit(`camera:${u.id}`, 20, 60 * 60_000)) throw new AgentError('rate_limited', 'Too many renders, retry later', 429);
  if (!CAMERA_EFFECTS.includes(a.effect as CameraEffect)) throw new AgentError('bad_request', `effect must be one of ${CAMERA_EFFECTS.join(', ')}`);
  const src = await ownReadyVideo(u.id, a.videoId);
  if (!src) throw new AgentError('not_found', 'videoId must be one of your ready videos', 404);
  if (!(await hasQuota(u.id))) throw new AgentError('quota_exceeded', `Monthly video quota reached (${APP_URL}/fr/dashboard/account)`, 402);
  const aspect = a.aspect === '16:9' || a.aspect === '1:1' ? a.aspect : '9:16';
  const id = await startCameraEffect(u.id, { sourceProject: src }, { effect: a.effect as CameraEffect, aspect,
    duration: src.duration ?? 6, strength: Math.min(2, Math.max(0.5, Number(a.strength) || 1)), title: typeof a.title === 'string' ? a.title : null });
  return { id, status: 'rendering', note: 'Rendering the camera move (about as long as the video); poll get_video.' };
}

export async function agentPublish(u: SessionUser, a: {
  videoId?: unknown; platforms?: unknown; caption?: unknown; youtubePrivacy?: unknown; tiktokPrivacy?: unknown; scheduledAt?: unknown;
}) {
  if (!rateLimit(`publish:${u.id}`, 10, 10 * 60_000)) throw new AgentError('rate_limited', 'Too many publications, retry in a few minutes', 429);
  const p = typeof a.videoId === 'string' ? await getProject(a.videoId, u.id) : null;
  if (!p) throw new AgentError('not_found', 'Video not found', 404);
  if (p.status !== 'ready') throw new AgentError('not_ready', `Video is ${p.status}, wait until it is ready`, 409);
  if (!p.approvedAt) {
    throw new AgentError('approval_required', `The creator must watch and approve this video in Synthia before it can be published: ${APP_URL}/fr/dashboard/library (an AI cannot approve).`, 409);
  }
  const list = sanitizePlatforms(a.platforms);
  if (!list.length) throw new AgentError('bad_request', 'platforms: youtube, tiktok, instagram, facebook, twitter');
  const connected = await connectedPlatforms(u.id);
  const missing = list.filter((x) => !connected[x]);
  if (missing.length) throw new AgentError('not_connected', `Not connected: ${missing.join(', ')} (${APP_URL}/fr/dashboard/accounts)`, 409);
  // TikTok: without an explicit privacy choice the video goes to the creator's TikTok inbox as a draft.
  const opts = sanitizeOptions({
    caption: a.caption, youtube: { privacy: a.youtubePrivacy },
    tiktok: typeof a.tiktokPrivacy === 'string' ? { mode: 'direct', privacy: a.tiktokPrivacy } : { mode: 'draft' },
  });
  if (typeof a.scheduledAt === 'string' && a.scheduledAt) {
    const when = new Date(a.scheduledAt);
    if (Number.isNaN(when.getTime()) || when.getTime() < Date.now() + 60_000) throw new AgentError('bad_request', 'scheduledAt must be a future ISO date');
    await updateProject(p.id, { platforms: list, publishOptions: opts, scheduledAt: when.toISOString(), publishStatus: 'scheduled', publishResults: null });
    return { id: p.id, publishStatus: 'scheduled', scheduledAt: when.toISOString(), platforms: list };
  }
  await updateProject(p.id, { publishStatus: 'publishing', platforms: list, publishOptions: opts, publishResults: null });
  void publishProject(p, list, opts).catch(async () => {
    await updateProject(p.id, { publishStatus: 'failed', publishResults: [{ success: false, error: 'upload_failed' }] }).catch(() => {});
  });
  return { id: p.id, publishStatus: 'publishing', platforms: list, note: 'Uploading; poll get_video for publishResults (links to the posts).' };
}

const TOOLS: ViralTool[] = ['hooks', 'titles', 'captions', 'ideas', 'rewrite', 'translate', 'hashtags'];

export async function agentWrite(u: SessionUser, a: { tool?: unknown; input?: unknown; lang?: unknown; platform?: unknown; targetLang?: unknown; engine?: unknown }) {
  if (!rateLimit(`viral:${u.id}`, 40, 10 * 60_000)) throw new AgentError('rate_limited', 'Too many requests', 429);
  if (!TOOLS.includes(a.tool as ViralTool)) throw new AgentError('bad_request', `tool must be one of ${TOOLS.join(', ')}`);
  if (typeof a.input !== 'string' || !a.input.trim()) throw new AgentError('bad_request', 'input is required');
  const lang = typeof a.lang === 'string' && LANG_NAMES[a.lang] ? a.lang : 'fr';
  let engine;
  try { engine = await textEngineFor(u.id, a.engine); } catch { throw new AgentError('not_connected', `Text engine ${String(a.engine)} is not connected`, 409); }
  const brand = await getBrandKit(u.id).catch(() => null);
  return withTextEngine(engine, () => viralTool({
    tool: a.tool as ViralTool, input: a.input as string, lang,
    platform: typeof a.platform === 'string' ? a.platform : undefined,
    targetLang: typeof a.targetLang === 'string' && LANG_NAMES[a.targetLang] ? a.targetLang : undefined,
    tone: brand?.tone ?? undefined,
  }));
}

/** Write a narrated script (voice-over text, title, hashtags) on a topic, without rendering anything. */
export async function agentWriteScript(u: SessionUser, a: { topic?: unknown; lang?: unknown; duration?: unknown; platform?: unknown; niche?: unknown; engine?: unknown }) {
  if (!rateLimit(`viral:${u.id}`, 40, 10 * 60_000)) throw new AgentError('rate_limited', 'Too many requests', 429);
  if (typeof a.topic !== 'string' || a.topic.trim().length < 3) throw new AgentError('bad_request', 'topic is required');
  const lang = typeof a.lang === 'string' && LANG_NAMES[a.lang] ? a.lang : 'fr';
  let engine;
  try { engine = await textEngineFor(u.id, a.engine); } catch { throw new AgentError('not_connected', `Text engine ${String(a.engine)} is not connected`, 409); }
  const brand = await getBrandKit(u.id).catch(() => null);
  return withTextEngine(engine, () => generateScriptGroq({
    topic: a.topic as string, niche: typeof a.niche === 'string' ? a.niche.slice(0, 80) : 'general',
    duration: Math.min(180, Math.max(15, Number(a.duration) || 45)),
    platform: typeof a.platform === 'string' ? a.platform.slice(0, 40) : 'TikTok', lang, tone: brand?.tone ?? undefined,
  }));
}

/**
 * Make a complete narrated video from a script: grammar check, voice, 100 % pronunciation check, word-synced
 * subtitles, images, render (counts in the monthly quota). The creator still approves it before any publication.
 */
export async function agentNarratedVideo(u: SessionUser, a: { script?: unknown; title?: unknown; lang?: unknown; format?: unknown }) {
  if (!rateLimit(`gen-narr:${u.id}`, 6, 10 * 60_000)) throw new AgentError('rate_limited', 'Too many videos at once, retry in a few minutes', 429);
  if (typeof a.script !== 'string' || a.script.trim().split(/\s+/).length < 8) throw new AgentError('bad_request', 'script (the text to narrate, 8 words or more) is required');
  if (a.script.length > 20_000) throw new AgentError('bad_request', 'script is too long (20 000 characters max)');
  if (!(await hasQuota(u.id))) throw new AgentError('quota_exceeded', `Monthly video quota reached (${APP_URL}/fr/dashboard/account)`, 402);
  const lang = typeof a.lang === 'string' && LANG_NAMES[a.lang] ? a.lang : 'fr';
  const resolution = a.format === '16:9' ? '1920x1080' : a.format === '1:1' ? '1080x1080' : '1080x1920';
  const id = await startNarration(u.id, { text: a.script, title: typeof a.title === 'string' ? a.title.slice(0, 120) : null, lang, resolution });
  return { id, status: 'rendering', note: 'Quality check, voice, subtitles and render run in the background (a few minutes); poll get_video. The creator must then watch and approve it in the Library.' };
}

/** Titles + thumbnails + description + hashtags for a ready video (the creator picks one in the Kit page). */
export async function agentKit(u: SessionUser, a: { videoId?: unknown; lang?: unknown; engine?: unknown; subject?: unknown }) {
  if (!rateLimit(`kit:${u.id}`, 20, 60 * 60_000)) throw new AgentError('rate_limited', 'Too many requests, retry later', 429);
  const p = typeof a.videoId === 'string' ? await getProject(a.videoId, u.id) : null;
  if (!p) throw new AgentError('not_found', 'Video not found', 404);
  if (p.status !== 'ready' || !p.outputFile) throw new AgentError('not_ready', `Video is ${p.status}, wait until it is ready`, 409);
  try {
    const kit = await generateKit(u.id, p, { lang: a.lang, engine: a.engine, subject: a.subject });
    return {
      videoId: p.id, titles: kit.packages.map((x, i) => ({ option: i + 1, title: x.title, thumbnailText: x.thumbnail })),
      description: kit.description, hashtags: kit.hashtags, caption: kit.caption,
      reviewAt: `${APP_URL}/fr/dashboard/kit?project=${p.id}`,
      note: 'Three thumbnails per format were rendered; the creator picks one (button "Use") in the Kit page.',
    };
  } catch (e) {
    const m = (e as Error).message;
    if (m === 'subject_required') throw new AgentError(m, 'This video has no title or script: give a subject');
    if (m === 'not_connected') throw new AgentError(m, `Text engine ${String(a.engine)} is not connected`, 409);
    throw new AgentError('failed', 'Kit generation failed, retry', 503);
  }
}
