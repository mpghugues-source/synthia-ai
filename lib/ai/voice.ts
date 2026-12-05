import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { withFailover, VOICE_PROVIDERS, OPENAI_VOICES, type Connection, type Provider } from './providers';

/**
 * Voice-over with the creator's OWN voice keys ("multi-API" for voices):
 *  - ElevenLabs: any voice of their account, including the voices they cloned there;
 *  - OpenAI TTS (gpt-4o-mini-tts) with their ChatGPT key.
 * Several keys per provider: a refused / out-of-credit / rate-limited key hands over to the next one.
 * Long texts are split on sentence boundaries and the pieces joined with FFmpeg.
 */

const run = promisify(execFile);

export interface VoiceChoice { provider: Provider; connectionId?: number; voice: string }

/** "elevenlabs", "elevenlabs:12" or "openai:3" + a voice id → a choice, or null for Synthia's built-in voices. */
export function parseVoiceEngine(engine: unknown, voice: unknown): VoiceChoice | null {
  if (typeof engine !== 'string') return null;
  const m = /^([a-z]+)(?::(\d{1,10}))?$/.exec(engine.trim());
  if (!m || !VOICE_PROVIDERS.includes(m[1] as Provider)) return null;
  const v = typeof voice === 'string' ? voice.trim() : '';
  if (m[1] === 'openai' && !OPENAI_VOICES.some((x) => x.id === v)) throw new Error('bad_voice');
  if (m[1] === 'elevenlabs' && !/^[A-Za-z0-9]{10,40}$/.test(v)) throw new Error('bad_voice');
  return { provider: m[1] as Provider, connectionId: m[2] ? Number(m[2]) : undefined, voice: v };
}

function chunks(text: string, max: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const s of text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?…])\s+/)) {
    if ((cur + ' ' + s).trim().length > max && cur) { out.push(cur.trim()); cur = ''; }
    if (s.length > max) { for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max)); continue; }
    cur += ` ${s}`;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

async function speakOnce(c: Connection, voice: string, text: string, lang: string): Promise<Buffer> {
  if (c.provider === 'elevenlabs') {
    const r = await axios.post(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}`,
      { text, model_id: 'eleven_multilingual_v2', voice_settings: { stability: 0.5, similarity_boost: 0.75 } },
      { params: { output_format: 'mp3_44100_128' }, headers: { 'xi-api-key': c.key, Accept: 'audio/mpeg' },
        responseType: 'arraybuffer', timeout: 180_000 });
    return Buffer.from(r.data);
  }
  if (c.provider === 'openai') {
    const r = await axios.post('https://api.openai.com/v1/audio/speech',
      { model: 'gpt-4o-mini-tts', voice, input: text, response_format: 'mp3',
        instructions: `Speak in ${lang} with a natural, engaging, energetic short-video narrator tone. Clear diction.` },
      { headers: { Authorization: `Bearer ${c.key}` }, responseType: 'arraybuffer', timeout: 180_000 });
    return Buffer.from(r.data);
  }
  throw new Error('not_a_voice_provider');
}

/** Speak `text` into `outputPath` (MP3) with the creator's voice key; returns the provider + key used. */
export async function speakWithOwnKey(userId: number, choice: VoiceChoice, text: string, lang: string, outputPath: string): Promise<{ connectionId: number }> {
  const parts = chunks(text, choice.provider === 'openai' ? 3800 : 4500);
  const { connection } = await withFailover(userId, choice.provider, choice.connectionId, async (c) => {
    const files: string[] = [];
    try {
      for (let i = 0; i < parts.length; i++) {
        const f = `${outputPath}.part${i}.mp3`;
        fs.writeFileSync(f, await speakOnce(c, choice.voice, parts[i], lang));
        files.push(f);
      }
      if (files.length === 1) fs.renameSync(files[0], outputPath);
      else {
        const list = `${outputPath}.txt`;
        fs.writeFileSync(list, files.map((f) => `file '${path.resolve(f).replace(/'/g, "'\\''")}'`).join('\n'));
        try {
          await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c:a', 'libmp3lame', '-b:a', '192k', outputPath], { timeout: 300_000 });
        } finally { fs.rmSync(list, { force: true }); }
      }
    } finally { files.forEach((f) => fs.rmSync(f, { force: true })); }
  });
  return { connectionId: connection.id };
}
