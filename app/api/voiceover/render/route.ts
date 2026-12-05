import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized } from '@/lib/session';
import { rateLimit } from '@/lib/rate-limit';
import { LANG_NAMES } from '@/lib/groq';
import { textEngineFor } from '@/lib/ai/providers';
import { hasQuota, quotaExceeded, CAPTION_STYLES, type CaptionStyle } from '@/lib/projects';
import { startVoiceover, ownReadySource, ownSample, type OriginalAudio, type VoAspect } from '@/lib/voiceover';
import { parseVoiceEngine } from '@/lib/ai/voice';
import { getConnection } from '@/lib/ai/providers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Make the voice-over: { script, lang, voiceId? (Synthia voice) | sample? (own cloned voice) | voiceEngine + voice
 * (own ElevenLabs / OpenAI keys: "elevenlabs", "elevenlabs:12", "openai"…), videoId? (lay it over that video),
 * original: mute|duck|keep, aspect, captionStyle, title, hashtags, engine } → { id }, poll /api/projects/:id.
 */
export async function POST(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  if (!rateLimit(`vo:${user.id}`, 15, 60 * 60_000)) return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  if (!(await hasQuota(user.id))) return NextResponse.json(quotaExceeded(req.headers.get('x-lang')), { status: 402 });
  const b = await req.json().catch(() => ({}));
  if (typeof b.script !== 'string' || b.script.trim().length < 3 || b.script.length > 12000) return NextResponse.json({ error: 'script_required' }, { status: 400 });
  const lang = LANG_NAMES[b.lang] ? b.lang : 'fr';
  const video = b.videoId ? await ownReadySource(user.id, b.videoId) : null;
  if (b.videoId && !video) return NextResponse.json({ error: 'video_not_ready' }, { status: 400 });
  const samplePath = b.sample ? ownSample(user.id, b.sample) : null;
  if (b.sample && !samplePath) return NextResponse.json({ error: 'sample_missing' }, { status: 400 });
  let ownVoice = null;
  try { ownVoice = parseVoiceEngine(b.voiceEngine, b.voice); } catch { return NextResponse.json({ error: 'bad_voice' }, { status: 400 }); }
  if (ownVoice) {
    const c = await getConnection(user.id, ownVoice.connectionId ?? ownVoice.provider);
    if (!c || c.provider !== ownVoice.provider) return NextResponse.json({ error: 'not_connected' }, { status: 409 });
  }
  let engine = null;
  try { engine = await textEngineFor(user.id, b.engine); } catch { /* proofreading falls back to Synthia */ }
  const id = await startVoiceover(user.id, {
    script: b.script.trim(), lang, video, samplePath: ownVoice ? null : samplePath, ownVoice,
    voiceId: typeof b.voiceId === 'string' && /^[A-Za-z0-9]{10,40}$/.test(b.voiceId) ? b.voiceId : undefined,
    original: (['mute', 'duck', 'keep'].includes(b.original) ? b.original : 'duck') as OriginalAudio,
    aspect: (['9:16', '16:9', '1:1', 'source'].includes(b.aspect) ? b.aspect : video ? 'source' : '9:16') as VoAspect,
    captionStyle: CAPTION_STYLES.includes(b.captionStyle) ? (b.captionStyle as CaptionStyle) : undefined,
    title: typeof b.title === 'string' ? b.title.slice(0, 120) : null,
    hashtags: Array.isArray(b.hashtags) ? b.hashtags.filter((h: unknown): h is string => typeof h === 'string').map((h: string) => h.slice(0, 60)) : [],
    engine,
  });
  return NextResponse.json({ id, status: 'rendering' });
}
