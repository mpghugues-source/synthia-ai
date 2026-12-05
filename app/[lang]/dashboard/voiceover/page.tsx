'use client';

import { useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { PageHeader, inputCls, btnPrimary, btnGhost } from '@/components/dashboard/Shell';

type Lang = 'fr' | 'en';
type Source = 'text' | 'voice' | 'video';
interface Proj { id: string; title: string | null; status: string; outputFile: string | null; duration: number | null }
interface Conn { id: number; provider: string; label: string | null; isDefault: boolean; keyHint: string | null; textModel: string | null; voices?: { id: string; name: string }[] }
interface Voice { id: string; name: string }

const LANGS: [string, string][] = [['fr', 'Français'], ['en', 'English'], ['es', 'Español'], ['pt', 'Português'], ['de', 'Deutsch'], ['it', 'Italiano'], ['sw', 'Kiswahili'], ['ar', 'العربية']];
const ENGINE_NAMES: Record<string, string> = { anthropic: 'Claude', openai: 'ChatGPT', gemini: 'Gemini', mistral: 'Mistral', deepseek: 'DeepSeek', xai: 'Grok', groq: 'Groq', openrouter: 'OpenRouter', elevenlabs: 'ElevenLabs' };
const STYLES: { id: string; fr: string; en: string }[] = [
  { id: 'punchy', fr: '⚡ Percutant', en: '⚡ Punchy' }, { id: 'story', fr: '📖 Histoire', en: '📖 Story' },
  { id: 'educational', fr: '🎓 Le saviez-vous', en: '🎓 Did you know' }, { id: 'emotional', fr: '💛 Émotion', en: '💛 Emotional' },
  { id: 'mystery', fr: '🕵️ Mystère', en: '🕵️ Mystery' }, { id: 'funny', fr: '😄 Humour', en: '😄 Funny' },
];

/** One engine option per key when a provider has several keys (the default one keeps auto-failover). */
function engineOptions(conns: Conn[], filter: (c: Conn) => boolean, lang: Lang) {
  const list = conns.filter(filter);
  return list.map((c) => {
    const several = list.filter((x) => x.provider === c.provider).length > 1;
    const value = c.provider === 'custom' || (several && !c.isDefault) ? `${c.provider}:${c.id}` : c.provider;
    const name = c.provider === 'custom' ? (c.label ?? 'API') : `${ENGINE_NAMES[c.provider] ?? c.provider}${several ? ` (${c.label || (c.isDefault ? (lang === 'fr' ? 'par défaut' : 'default') : `···${c.keyHint}`)})` : ''}`;
    return { value, name, conn: c };
  });
}

export default function VoiceoverPage() {
  const { lang: l } = useParams<{ lang: string }>();
  const lang: Lang = l === 'en' ? 'en' : 'fr';
  const fr = lang === 'fr';

  const [videos, setVideos] = useState<Proj[]>([]);
  const [conns, setConns] = useState<Conn[]>([]);
  const [synthiaVoices, setSynthiaVoices] = useState<Voice[]>([]);
  useEffect(() => {
    fetch('/api/projects').then((r) => r.json()).then((j) => setVideos((j.projects ?? []).filter((p: Proj) => p.status === 'ready' && p.outputFile))).catch(() => {});
    fetch('/api/integrations').then((r) => r.json()).then((j) => setConns(j.connections ?? [])).catch(() => {});
    fetch('/api/voices').then((r) => r.json()).then((j) => setSynthiaVoices((j.voices ?? []).map((v: Voice) => ({ id: v.id, name: v.name })))).catch(() => {});
  }, []);

  // ── 1. Source ──
  const [source, setSource] = useState<Source>('text');
  const [text, setText] = useState('');
  const [outLang, setOutLang] = useState<string>(lang);
  const [audio, setAudio] = useState<File | null>(null);
  const [keepSample, setKeepSample] = useState(true);
  const [sample, setSample] = useState<string | null>(null);
  const [videoId, setVideoId] = useState('');
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [heard, setHeard] = useState('');                       // what the video says: keeps the new script in sync
  const [srcState, setSrcState] = useState<{ status: string; error?: string } | null>(null);

  // microphone recording (WebM/Opus or Ogg in the browser)
  const rec = useRef<MediaRecorder | null>(null);
  const [recording, setRecording] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);
  const recTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const startRec = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mr = new MediaRecorder(stream);
      const parts: Blob[] = [];
      mr.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
      mr.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const type = mr.mimeType || 'audio/webm';
        setAudio(new File(parts, `enregistrement.${type.includes('ogg') ? 'ogg' : type.includes('mp4') ? 'm4a' : 'webm'}`, { type }));
      };
      mr.start(); rec.current = mr; setRecording(true); setRecSeconds(0);
      recTimer.current = setInterval(() => setRecSeconds((s) => { if (s >= 299) stopRec(); return s + 1; }), 1000);
    } catch { setSrcState({ status: 'failed', error: fr ? 'Micro inaccessible : autorisez-le dans le navigateur.' : 'Microphone unavailable: allow it in your browser.' }); }
  };
  const stopRec = () => { rec.current?.state === 'recording' && rec.current.stop(); setRecording(false); if (recTimer.current) clearInterval(recTimer.current); };
  useEffect(() => () => { if (recTimer.current) clearInterval(recTimer.current); }, []);

  const pollTranscript = (id: string, onText: (t: string, s: string | null) => void) => new Promise<void>((resolve) => {
    const t = setInterval(async () => {
      const j = await fetch(`/api/voiceover/transcribe?id=${id}`).then((r) => r.json()).catch(() => null);
      if (!j || j.status === 'running') return;
      clearInterval(t);
      if (j.status === 'done') { onText(j.text ?? '', j.sample ?? null); setSrcState({ status: 'done' }); }
      else setSrcState({ status: 'failed', error: errText(j.error ?? j.status) });
      resolve();
    }, 3000);
  });

  const errText = (e?: string) => (({
    too_large: fr ? 'Fichier trop lourd (25 Mo max pour l’audio).' : 'File too large (25 MB max for audio).',
    not_audio: fr ? 'Ce fichier n’est pas un audio reconnu (MP3, WAV, M4A, OGG, WebM, FLAC).' : 'Not a recognised audio file (MP3, WAV, M4A, OGG, WebM, FLAC).',
    no_audio: fr ? 'Aucune piste son dans ce fichier.' : 'No sound track in this file.',
    no_speech: fr ? 'Aucune parole détectée : écrivez le texte vous-même.' : 'No speech detected: type the text yourself.',
    too_long: fr ? 'Source trop longue (10 min max).' : 'Source too long (10 min max).',
    busy: fr ? 'Déjà 2 transcriptions en cours, patientez.' : 'Already 2 transcriptions running, please wait.',
    rate_limited: fr ? 'Trop de demandes, réessayez plus tard.' : 'Too many requests, retry later.',
    not_connected: fr ? 'Cette IA n’est pas connectée (Connexions IA).' : 'This AI is not connected (AI connections).',
    ai_failed: fr ? 'L’IA n’a pas répondu, réessayez ou changez d’IA.' : 'The AI did not answer, retry or pick another AI.',
    quota_exceeded: fr ? 'Quota mensuel atteint.' : 'Monthly quota reached.',
    bad_voice: fr ? 'Choisissez une voix.' : 'Pick a voice.',
    video_not_ready: fr ? 'La vidéo n’est pas prête.' : 'The video is not ready.',
  } as Record<string, string>)[e ?? ''] ?? e);

  const transcribeVoice = async () => {
    if (!audio) return;
    setSrcState({ status: 'running' });
    const fd = new FormData(); fd.append('audio', audio); fd.append('lang', outLang); fd.append('keepSample', keepSample ? '1' : '0');
    const r = await fetch('/api/voiceover/transcribe', { method: 'POST', body: fd });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setSrcState({ status: 'failed', error: errText(j.error) }); return; }
    await pollTranscript(j.id, (t, s) => { setText(t); if (s) { setSample(s); setVoiceMode('clone'); } });
  };

  const waitReady = (id: string) => new Promise<boolean>((resolve) => {
    const t = setInterval(async () => {
      const j = await fetch(`/api/projects/${id}`).then((r) => r.json()).catch(() => null);
      const p = j?.project ?? j;
      if (p?.status === 'ready' || p?.status === 'failed') { clearInterval(t); resolve(p.status === 'ready'); }
    }, 4000);
  });
  const transcribeVideo = async () => {
    setSrcState({ status: 'running' });
    let id = videoId;
    if (!id && videoFile) {
      const fd = new FormData(); fd.append('file', videoFile); fd.append('title', videoFile.name.replace(/\.[^.]+$/, '')); fd.append('source', 'voiceover');
      const r = await fetch('/api/media/import', { method: 'POST', body: fd });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setSrcState({ status: 'failed', error: j.message ?? j.error }); return; }
      if (!(await waitReady(j.id))) { setSrcState({ status: 'failed', error: fr ? 'Import de la vidéo échoué.' : 'Video import failed.' }); return; }
      id = j.id; setVideoId(j.id);
      setVideos((v) => [{ id: j.id, title: videoFile.name, status: 'ready', outputFile: 'x', duration: null }, ...v]);
    }
    if (!id) return;
    const r = await fetch('/api/voiceover/transcribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ videoId: id, lang: outLang, keepSample }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setSrcState({ status: 'failed', error: errText(j.error) }); return; }
    await pollTranscript(j.id, (t, s) => { setHeard(t); setText(t); if (s) setSample(s); });
  };

  // ── 2. Viral script ──
  const textEngines = engineOptions(conns, (c) => Boolean(c.textModel), lang);
  const [opt, setOpt] = useState({ platform: 'TikTok', seconds: 45, style: 'punchy', engine: 'synthia', keep: false });
  const [script, setScript] = useState('');
  const [extra, setExtra] = useState<{ hooks: string[]; title: string; caption: string; hashtags: string[] } | null>(null);
  const [scriptState, setScriptState] = useState<{ status: string; error?: string } | null>(null);
  const makeScript = async () => {
    setScriptState({ status: 'running' });
    const r = await fetch('/api/voiceover/script', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, lang: outLang, ...opt, context: source === 'video' && heard ? heard : undefined }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setScriptState({ status: 'failed', error: errText(j.error) }); return; }
    setScript(j.script); setExtra({ hooks: j.hooks ?? [], title: j.title ?? '', caption: j.caption ?? '', hashtags: j.hashtags ?? [] });
    setScriptState(null);
  };
  const useHook = (h: string) => setScript((s) => { const rest = s.replace(/^[^.!?…\n]*[.!?…]?\s*/, ''); return `${h}${/[.!?…]$/.test(h) ? '' : '.'} ${rest}`.trim(); });

  // ── 3. Voice + render ──
  const voiceKeys = engineOptions(conns, (c) => c.provider === 'elevenlabs' || c.provider === 'openai', lang);
  const [voiceMode, setVoiceMode] = useState<'synthia' | 'clone' | 'own'>('synthia');
  const [synthiaVoice, setSynthiaVoice] = useState('');
  const [ownEngine, setOwnEngine] = useState('');
  const ownSel = voiceKeys.find((k) => k.value === ownEngine) ?? voiceKeys[0];
  const [ownVoice, setOwnVoice] = useState('');
  useEffect(() => { setOwnVoice(ownSel?.conn.voices?.[0]?.id ?? ''); }, [ownSel?.value]); // eslint-disable-line react-hooks/exhaustive-deps
  const [render, setRender] = useState({ original: 'duck', aspect: '9:16', captionStyle: 'box', useVideo: true });
  const [out, setOut] = useState<{ id?: string; status: string; error?: string } | null>(null);
  const create = async () => {
    setOut({ status: 'sending' });
    const body: Record<string, unknown> = {
      script, lang: outLang, title: extra?.title, hashtags: extra?.hashtags, engine: opt.engine,
      original: render.original, aspect: source === 'video' && render.useVideo ? 'source' : render.aspect, captionStyle: render.captionStyle,
      videoId: source === 'video' && render.useVideo && videoId ? videoId : undefined,
    };
    if (voiceMode === 'clone' && sample) body.sample = sample;
    if (voiceMode === 'own' && ownSel) { body.voiceEngine = ownSel.value; body.voice = ownVoice; }
    if (voiceMode === 'synthia' && synthiaVoice) body.voiceId = synthiaVoice;
    const r = await fetch('/api/voiceover/render', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-lang': lang }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setOut({ status: 'failed', error: errText(j.code ?? j.error) }); return; }
    setOut({ id: j.id, status: 'rendering' });
    const t = setInterval(async () => {
      const p = await fetch(`/api/projects/${j.id}`).then((x) => x.json()).catch(() => null);
      const q = p?.project ?? p;
      if (!q?.status) return;
      setOut({ id: j.id, status: q.status, error: q.error ?? undefined });
      if (q.status === 'ready' || q.status === 'failed') clearInterval(t);
    }, 5000);
  };

  const section = 'rounded-3xl border border-[#2A2A45] bg-[#101024] p-5 sm:p-6 mb-6';
  const tab = (on: boolean) => `px-4 py-2 rounded-xl text-sm font-semibold ${on ? 'bg-violet-600 text-white' : 'bg-white/5 text-slate-300 hover:bg-white/10'}`;
  const running = srcState?.status === 'running';

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
      <PageHeader title={fr ? 'Voix off virale' : 'Viral voice-over'}
        subtitle={fr ? 'À partir d’un texte, de votre voix ou d’une vidéo : l’IA écrit une voix off qui accroche dès la 1re seconde, une voix la lit (la vôtre si vous voulez), puis Synthia la pose sur votre vidéo avec les sous-titres.'
          : 'From a text, your voice or a video: the AI writes a voice-over that hooks from second one, a voice reads it (yours if you like), then Synthia lays it on your video with captions.'} />

      {/* 1. Source */}
      <section className={section}>
        <h2 className="text-lg font-bold text-white mb-3">1 · {fr ? 'Votre point de départ' : 'Your starting point'}</h2>
        <div className="flex flex-wrap gap-2 mb-4">
          <button className={tab(source === 'text')} onClick={() => setSource('text')}>✍️ {fr ? 'Texte' : 'Text'}</button>
          <button className={tab(source === 'voice')} onClick={() => setSource('voice')}>🎙️ {fr ? 'Voix' : 'Voice'}</button>
          <button className={tab(source === 'video')} onClick={() => setSource('video')}>🎬 {fr ? 'Vidéo' : 'Video'}</button>
          <label className="ml-auto text-xs text-slate-400 flex items-center gap-2">{fr ? 'Langue' : 'Language'}
            <select value={outLang} onChange={(e) => setOutLang(e.target.value)} className={`${inputCls} py-2 w-36`}>
              {LANGS.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
            </select>
          </label>
        </div>

        {source === 'voice' && (
          <div className="space-y-3 mb-4">
            <div className="flex flex-wrap items-center gap-3">
              {!recording
                ? <button onClick={startRec} className={btnGhost}>⏺ {fr ? 'Enregistrer au micro' : 'Record with the mic'}</button>
                : <button onClick={stopRec} className={`${btnGhost} border-red-500 text-red-300`}>⏹ {fr ? 'Arrêter' : 'Stop'} ({recSeconds} s)</button>}
              <span className="text-xs text-slate-500">{fr ? 'ou' : 'or'}</span>
              <input type="file" accept="audio/*,.m4a,.mp3,.wav,.ogg,.webm,.flac" onChange={(e) => setAudio(e.target.files?.[0] ?? null)} className={`${inputCls} py-2 max-w-xs`} />
            </div>
            {audio && <audio controls src={URL.createObjectURL(audio)} className="w-full" />}
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input type="checkbox" checked={keepSample} onChange={(e) => setKeepSample(e.target.checked)} />
              {fr ? 'Garder ma voix pour la voix off (clonage, 30 s max conservées)' : 'Keep my voice for the voice-over (cloning, 30 s max kept)'}
            </label>
            <button disabled={!audio || running} onClick={transcribeVoice} className={btnPrimary}>{running ? '…' : fr ? 'Transcrire ma voix' : 'Transcribe my voice'}</button>
          </div>
        )}

        {source === 'video' && (
          <div className="space-y-3 mb-4">
            <div className="grid sm:grid-cols-2 gap-3">
              <label className="text-xs text-slate-400">{fr ? 'Vidéo de la Bibliothèque' : 'Library video'}
                <select value={videoId} onChange={(e) => { setVideoId(e.target.value); setVideoFile(null); }} className={`${inputCls} mt-1 py-2`}>
                  <option value="">—</option>
                  {videos.map((v) => <option key={v.id} value={v.id}>{v.title || v.id.slice(0, 8)}{v.duration ? ` · ${v.duration}s` : ''}</option>)}
                </select>
              </label>
              <label className="text-xs text-slate-400">{fr ? '… ou envoyer une vidéo (100 Mo max)' : '… or upload a video (100 MB max)'}
                <input type="file" accept="video/mp4,video/quicktime,video/webm" onChange={(e) => { setVideoFile(e.target.files?.[0] ?? null); setVideoId(''); }} className={`${inputCls} mt-1 py-2`} />
              </label>
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input type="checkbox" checked={keepSample} onChange={(e) => setKeepSample(e.target.checked)} />
              {fr ? 'C’est ma voix dans la vidéo : la garder pour la cloner' : 'That is my voice in the video: keep it to clone it'}
            </label>
            <div className="flex flex-wrap gap-2 items-center">
              <button disabled={(!videoId && !videoFile) || running} onClick={transcribeVideo} className={btnPrimary}>{running ? '…' : fr ? 'Écouter la vidéo' : 'Listen to the video'}</button>
              <span className="text-xs text-slate-500">{fr ? 'ou écrivez directement le sujet ci-dessous (vidéo sans parole).' : 'or type the topic below (video without speech).'}</span>
            </div>
          </div>
        )}

        {srcState?.status === 'running' && <p className="text-sm text-slate-300 mb-3">⏳ {fr ? 'Écoute en cours (1 à 3 min)…' : 'Listening (1 to 3 min)…'}</p>}
        {srcState?.status === 'failed' && <p className="text-sm text-amber-300 mb-3">{srcState.error}</p>}
        {sample && <p className="text-xs text-green-400 mb-3">✓ {fr ? 'Votre voix est prête pour le clonage.' : 'Your voice is ready for cloning.'}</p>}

        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={6} maxLength={12000} className={inputCls}
          placeholder={fr ? 'Collez un texte, un article, une idée… ou le texte transcrit apparaît ici.' : 'Paste a text, an article, an idea… or the transcript lands here.'} />
      </section>

      {/* 2. Script */}
      <section className={section}>
        <h2 className="text-lg font-bold text-white mb-3">2 · {fr ? 'Le script viral' : 'The viral script'}</h2>
        <div className="flex flex-wrap gap-3 items-end mb-3">
          <label className="text-xs text-slate-400">{fr ? 'Réseau' : 'Network'}
            <select value={opt.platform} onChange={(e) => setOpt({ ...opt, platform: e.target.value })} className={`${inputCls} mt-1 py-2 w-40`}>
              {['TikTok', 'Instagram Reels', 'YouTube Shorts', 'YouTube', 'Facebook', 'X'].map((p) => <option key={p}>{p}</option>)}
            </select>
          </label>
          <label className="text-xs text-slate-400">{fr ? 'Durée visée' : 'Target length'}
            <select value={opt.seconds} onChange={(e) => setOpt({ ...opt, seconds: Number(e.target.value) })} className={`${inputCls} mt-1 py-2 w-28`}>
              {[15, 30, 45, 60, 90, 120, 180].map((s) => <option key={s} value={s}>{s} s</option>)}
            </select>
          </label>
          <label className="text-xs text-slate-400">Style
            <select value={opt.style} onChange={(e) => setOpt({ ...opt, style: e.target.value })} className={`${inputCls} mt-1 py-2 w-44`}>
              {STYLES.map((s) => <option key={s.id} value={s.id}>{fr ? s.fr : s.en}</option>)}
            </select>
          </label>
          <label className="text-xs text-slate-400">{fr ? 'IA qui écrit' : 'AI writer'}
            <select value={opt.engine} onChange={(e) => setOpt({ ...opt, engine: e.target.value })} className={`${inputCls} mt-1 py-2 w-52`}>
              <option value="synthia">Synthia (inclus)</option>
              {textEngines.map((e) => <option key={e.conn.id} value={e.value}>{e.name} · {e.conn.textModel}</option>)}
            </select>
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300 pb-3">
            <input type="checkbox" checked={opt.keep} onChange={(e) => setOpt({ ...opt, keep: e.target.checked })} />
            {fr ? 'Garder mon texte (juste le nettoyer)' : 'Keep my text (just clean it)'}
          </label>
        </div>
        <div className="flex gap-2 mb-3">
          <button disabled={text.trim().length < 3 || scriptState?.status === 'running'} onClick={makeScript} className={btnPrimary}>
            {scriptState?.status === 'running' ? '…' : fr ? '🚀 Rendre viral' : '🚀 Make it viral'}</button>
          <button disabled={text.trim().length < 3} onClick={() => setScript(text)} className={btnGhost}>{fr ? 'Utiliser le texte tel quel' : 'Use the text as is'}</button>
        </div>
        {scriptState?.status === 'failed' && <p className="text-sm text-amber-300 mb-3">{scriptState.error}</p>}
        {extra && extra.hooks.length > 0 && (
          <div className="mb-3">
            <div className="text-xs text-slate-400 mb-1">{fr ? 'Autres accroches (cliquez pour remplacer la 1re phrase) :' : 'Other hooks (click to replace the first sentence):'}</div>
            <div className="flex flex-wrap gap-2">{extra.hooks.map((h) => <button key={h} onClick={() => useHook(h)} className={`${btnGhost} text-left`}>{h}</button>)}</div>
          </div>
        )}
        <textarea value={script} onChange={(e) => setScript(e.target.value)} rows={8} maxLength={12000} className={inputCls}
          placeholder={fr ? 'Le script de la voix off (modifiable).' : 'The voice-over script (editable).'} />
        {script && <p className="text-[11px] text-slate-500 mt-1">≈ {Math.round(script.split(/\s+/).filter(Boolean).length / 2.5)} s · {script.split(/\s+/).filter(Boolean).length} {fr ? 'mots' : 'words'}</p>}
        {extra && (extra.title || extra.caption) && (
          <div className="mt-3 text-xs text-slate-300 space-y-1">
            {extra.title && <div><span className="text-slate-500">{fr ? 'Titre' : 'Title'} :</span> {extra.title}</div>}
            {extra.caption && <div><span className="text-slate-500">{fr ? 'Légende' : 'Caption'} :</span> {extra.caption} {extra.hashtags.join(' ')}</div>}
          </div>
        )}
      </section>

      {/* 3. Voice + video */}
      <section className={section}>
        <h2 className="text-lg font-bold text-white mb-3">3 · {fr ? 'La voix et la vidéo' : 'Voice and video'}</h2>
        <div className="flex flex-wrap gap-2 mb-3">
          <button className={tab(voiceMode === 'synthia')} onClick={() => setVoiceMode('synthia')}>🎧 {fr ? 'Voix Synthia' : 'Synthia voices'}</button>
          <button className={tab(voiceMode === 'own')} onClick={() => setVoiceMode('own')} disabled={!voiceKeys.length}
            title={voiceKeys.length ? '' : fr ? 'Ajoutez une clé ElevenLabs ou ChatGPT dans Connexions IA' : 'Add an ElevenLabs or ChatGPT key in AI connections'}>🔑 {fr ? 'Mes clés voix' : 'My voice keys'}</button>
          <button className={tab(voiceMode === 'clone')} onClick={() => setVoiceMode('clone')} disabled={!sample}
            title={sample ? '' : fr ? 'Enregistrez ou envoyez votre voix à l’étape 1' : 'Record or upload your voice in step 1'}>🗣️ {fr ? 'Ma propre voix' : 'My own voice'}</button>
        </div>
        {voiceMode === 'synthia' && (
          <select value={synthiaVoice} onChange={(e) => setSynthiaVoice(e.target.value)} className={`${inputCls} py-2 max-w-xs mb-3`}>
            <option value="">{fr ? 'Voix par défaut de la langue' : 'Default voice for the language'}</option>
            {synthiaVoices.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        )}
        {voiceMode === 'own' && ownSel && (
          <div className="flex flex-wrap gap-3 mb-3">
            <select value={ownSel.value} onChange={(e) => setOwnEngine(e.target.value)} className={`${inputCls} py-2 w-56`}>
              {voiceKeys.map((k) => <option key={k.conn.id} value={k.value}>{k.name}</option>)}
            </select>
            <select value={ownVoice} onChange={(e) => setOwnVoice(e.target.value)} className={`${inputCls} py-2 w-56`}>
              {(ownSel.conn.voices ?? []).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
            <span className="text-[11px] text-slate-500 self-center">{fr ? 'Si la clé échoue, la suivante du même fournisseur prend le relais.' : 'If the key fails, the next one of the same provider takes over.'}</span>
          </div>
        )}
        {voiceMode === 'clone' && <p className="text-xs text-slate-400 mb-3">{fr ? 'Votre voix est clonée sur le serveur Synthia (XTTS). Sans carte graphique cela prend 10 à 30 min : vous pouvez quitter la page.' : 'Your voice is cloned on the Synthia server (XTTS). Without a GPU this takes 10 to 30 min: you can leave the page.'}</p>}

        <div className="flex flex-wrap gap-3 items-end">
          {source === 'video' && videoId && (
            <label className="flex items-center gap-2 text-xs text-slate-300 pb-3">
              <input type="checkbox" checked={render.useVideo} onChange={(e) => setRender({ ...render, useVideo: e.target.checked })} />
              {fr ? 'Poser la voix sur ma vidéo' : 'Lay the voice on my video'}
            </label>
          )}
          {source === 'video' && videoId && render.useVideo ? (
            <label className="text-xs text-slate-400">{fr ? 'Son d’origine' : 'Original sound'}
              <select value={render.original} onChange={(e) => setRender({ ...render, original: e.target.value })} className={`${inputCls} mt-1 py-2 w-44`}>
                <option value="duck">{fr ? 'Baissé (12 %)' : 'Lowered (12%)'}</option>
                <option value="keep">{fr ? 'Gardé (45 %)' : 'Kept (45%)'}</option>
                <option value="mute">{fr ? 'Coupé' : 'Muted'}</option>
              </select>
            </label>
          ) : (
            <label className="text-xs text-slate-400">Format
              <select value={render.aspect} onChange={(e) => setRender({ ...render, aspect: e.target.value })} className={`${inputCls} mt-1 py-2 w-36`}>
                <option value="9:16">9:16 (Shorts)</option><option value="16:9">16:9 (YouTube)</option><option value="1:1">1:1</option>
              </select>
            </label>
          )}
          <label className="text-xs text-slate-400">{fr ? 'Sous-titres' : 'Captions'}
            <select value={render.captionStyle} onChange={(e) => setRender({ ...render, captionStyle: e.target.value })} className={`${inputCls} mt-1 py-2 w-36`}>
              <option value="box">Box</option><option value="bold">Bold</option><option value="neon">Neon</option><option value="minimal">Minimal</option><option value="none">{fr ? 'Aucun' : 'None'}</option>
            </select>
          </label>
          <button disabled={script.trim().length < 3 || out?.status === 'rendering' || out?.status === 'sending' || (voiceMode === 'own' && !ownVoice)} onClick={create} className={btnPrimary}>
            🎤 {fr ? 'Créer la voix off' : 'Create the voice-over'}</button>
        </div>
        {out && (
          <p className={`text-sm mt-4 ${out.status === 'failed' ? 'text-amber-300' : 'text-slate-300'}`}>
            {out.status === 'sending' && (fr ? 'Envoi…' : 'Sending…')}
            {out.status === 'rendering' && (fr ? '⏳ Relecture, voix, contrôle qualité puis montage… vous pouvez quitter la page.' : '⏳ Proofreading, voice, quality check, then editing… you can leave the page.')}
            {out.status === 'ready' && <>✓ {fr ? 'Prête ! Regardez-la et approuvez-la dans la Bibliothèque.' : 'Ready! Watch and approve it in the Library.'}
              <a href={`/${lang}/dashboard/library`} className="ml-2 text-violet-400">{fr ? 'Bibliothèque →' : 'Library →'}</a>
              <a href={`/api/voiceover/${out.id}/audio`} className="ml-3 text-violet-400">⬇ {fr ? 'Voix off seule (MP3)' : 'Voice-over only (MP3)'}</a>
              <a href={`/${lang}/dashboard/music`} className="ml-3 text-violet-400">🎵 {fr ? 'Lui composer une musique' : 'Compose music for it'}</a></>}
            {out.status === 'failed' && <>{fr ? 'Échec :' : 'Failed:'} {out.error}</>}
          </p>
        )}
      </section>
    </div>
  );
}
