'use client';

import { useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { PageHeader, inputCls, btnPrimary, btnGhost } from '@/components/dashboard/Shell';

type Lang = 'fr' | 'en';
type Source = 'voice' | 'text' | 'image' | 'video';
interface Proj { id: string; title: string | null; status: string; outputFile: string | null; mode: string; duration: number | null }
interface Conn { id: number; provider: string; label: string | null; isDefault: boolean; keyHint: string | null; textModel: string | null }
interface Job { status: string; stage?: string; brief?: { prompt: string; bpm: number; mood: string; title: string } | null; token?: string | null; projectId?: string | null; error?: string | null }

const STORE = 'synthia-montage-v1';

export default function MusicPage() {
  const { lang: l } = useParams<{ lang: string }>();
  const lang: Lang = l === 'en' ? 'en' : 'fr';
  const fr = lang === 'fr';

  const [videos, setVideos] = useState<Proj[]>([]);
  const [conns, setConns] = useState<Conn[]>([]);
  useEffect(() => {
    fetch('/api/projects').then((r) => r.json()).then((j) => setVideos((j.projects ?? []).filter((p: Proj) => p.status === 'ready' && p.outputFile))).catch(() => {});
    fetch('/api/integrations').then((r) => r.json()).then((j) => setConns(j.connections ?? [])).catch(() => {});
  }, []);
  const replicateKeys = conns.filter((c) => c.provider === 'replicate');
  const textKeys = conns.filter((c) => c.textModel);

  const [source, setSource] = useState<Source>('voice');
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [videoId, setVideoId] = useState('');
  const [o, setO] = useState({ engine: 'synthia', textEngine: 'synthia', seconds: 30, hint: '', description: '', applyToVideo: true, musicVolume: 0.18 });
  const [job, setJob] = useState<Job | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);

  // voice notes recorded in the browser
  const rec = useRef<MediaRecorder | null>(null);
  const [recording, setRecording] = useState(false);
  const toggleRec = async () => {
    if (recording) { rec.current?.stop(); setRecording(false); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mr = new MediaRecorder(stream); const parts: Blob[] = [];
      mr.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
      mr.onstop = () => { stream.getTracks().forEach((t) => t.stop()); const type = mr.mimeType || 'audio/webm'; setFile(new File(parts, `voix.${type.includes('ogg') ? 'ogg' : 'webm'}`, { type })); };
      mr.start(); rec.current = mr; setRecording(true);
    } catch { alert(fr ? 'Micro inaccessible : autorisez-le dans le navigateur.' : 'Microphone unavailable: allow it in the browser.'); }
  };

  const ERR: Record<string, string> = {
    too_large: fr ? 'Fichier trop lourd (50 Mo max).' : 'File too large (50 MB max).', unsupported: fr ? 'Format non reconnu.' : 'Unsupported format.',
    busy: fr ? 'Déjà 2 musiques en cours.' : 'Already 2 tracks in progress.', not_connected: fr ? 'Clé Replicate non connectée.' : 'Replicate key not connected.',
    rate_limited: fr ? 'Trop de demandes, réessayez plus tard.' : 'Too many requests, retry later.', video_not_ready: fr ? 'Choisissez une vidéo prête.' : 'Pick a ready video.',
    quota_exceeded: fr ? 'Quota mensuel atteint.' : 'Monthly quota reached.',
  };
  const go = async () => {
    setJob({ status: 'sending' });
    let r: Response;
    const common = { source, engine: o.engine, textEngine: o.textEngine, seconds: String(o.seconds), hint: o.hint };
    if (source === 'voice' || source === 'image') {
      const fd = new FormData();
      Object.entries(common).forEach(([k, v]) => fd.append(k, v));
      if (file) fd.append('file', file);
      fd.append('description', o.description);
      r = await fetch('/api/music/generate', { method: 'POST', body: fd });
    } else {
      r = await fetch('/api/music/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-lang': lang },
        body: JSON.stringify({ ...common, seconds: o.seconds, text, videoId, applyToVideo: source === 'video' && o.applyToVideo, musicVolume: o.musicVolume }) });
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setJob({ status: 'failed', error: ERR[j.code ?? j.error] ?? j.error }); return; }
    setJob({ status: 'running', stage: 'analysing' });
    timer.current = setInterval(async () => {
      const s = await fetch(`/api/music/generate?id=${j.id}`).then((x) => x.json()).catch(() => null);
      if (!s?.status) return;
      setJob(s);
      if (s.status !== 'running' && timer.current) clearInterval(timer.current);
    }, 5000);
  };
  const toEditor = () => {
    if (!job?.token) return;
    try {
      const s = JSON.parse(localStorage.getItem(STORE) ?? '{}');
      localStorage.setItem(STORE, JSON.stringify({ ...s, music: { file: job.token, name: job.brief?.title || 'Musique IA', volume: 0.15, preview: null } }));
    } catch { /* ignore */ }
    location.href = `/${lang}/dashboard/editor`;
  };

  const STAGES: Record<string, string> = {
    analysing: fr ? '🔎 Analyse de la source (ce qui est dit, couleurs, rythme)…' : '🔎 Reading the source (speech, colours, pace)…',
    brief: fr ? '✍️ L’IA écrit le brief musical…' : '✍️ The AI writes the music brief…',
    generating: o.engine === 'synthia' ? (fr ? '🎼 Composition sur le serveur Synthia (sans carte graphique : 30 à 90 min, vous pouvez quitter la page)…' : '🎼 Composing on the Synthia server (no GPU: 30 to 90 min, you can leave)…')
      : (fr ? '🎼 Composition chez Replicate (1 à 5 min)…' : '🎼 Composing on Replicate (1 to 5 min)…'),
    mixing: fr ? '🎚️ Mixage sous la vidéo…' : '🎚️ Mixing under the video…',
  };
  const section = 'rounded-3xl border border-[#2A2A45] bg-[#101024] p-5 sm:p-6 mb-6';
  const tab = (on: boolean) => `px-4 py-2 rounded-xl text-sm font-semibold ${on ? 'bg-violet-600 text-white' : 'bg-white/5 text-slate-300 hover:bg-white/10'}`;
  const ready = source === 'text' ? text.trim().length >= 3 : source === 'video' ? Boolean(videoId) : Boolean(file);

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
      <PageHeader title={fr ? 'Musique IA' : 'AI music'}
        subtitle={fr ? 'Une musique originale composée pour votre contenu : l’IA écoute votre voix off, lit votre texte, regarde votre image ou votre vidéo, puis compose une musique de fond qui laisse la place à la voix.'
          : 'Original music composed for your content: the AI listens to your voice-over, reads your text, looks at your picture or video, then composes background music that leaves room for the voice.'} />

      <section className={section}>
        <h2 className="text-lg font-bold text-white mb-3">1 · {fr ? 'À partir de…' : 'From…'}</h2>
        <div className="flex flex-wrap gap-2 mb-4">
          <button className={tab(source === 'voice')} onClick={() => { setSource('voice'); setFile(null); }}>🎙️ {fr ? 'Voix off' : 'Voice-over'}</button>
          <button className={tab(source === 'text')} onClick={() => setSource('text')}>✍️ {fr ? 'Texte' : 'Text'}</button>
          <button className={tab(source === 'image')} onClick={() => { setSource('image'); setFile(null); }}>🖼️ Image</button>
          <button className={tab(source === 'video')} onClick={() => setSource('video')}>🎬 {fr ? 'Vidéo' : 'Video'}</button>
        </div>
        {source === 'voice' && (
          <div className="flex flex-wrap gap-3 items-center">
            <button onClick={toggleRec} className={`${btnGhost} ${recording ? 'border-red-500 text-red-300' : ''}`}>{recording ? `⏹ ${fr ? 'Arrêter' : 'Stop'}` : `⏺ ${fr ? 'Enregistrer' : 'Record'}`}</button>
            <input type="file" accept="audio/*,.m4a,.mp3,.wav,.ogg,.webm,.flac" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className={`${inputCls} py-2 max-w-xs`} />
            {file && <span className="text-xs text-green-400">✓ {file.name}</span>}
            <p className="w-full text-[11px] text-slate-500">{fr ? 'Pour une voix off déjà montée dans une vidéo de la Bibliothèque, choisissez l’onglet Vidéo.' : 'For a voice-over already in a Library video, use the Video tab.'}</p>
          </div>
        )}
        {source === 'text' && <textarea value={text} onChange={(e) => setText(e.target.value)} rows={5} maxLength={12000} className={inputCls} placeholder={fr ? 'Votre script, votre idée, l’ambiance voulue…' : 'Your script, your idea, the vibe you want…'} />}
        {source === 'image' && (
          <div className="space-y-2">
            <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className={`${inputCls} py-2 max-w-xs`} />
            {file && <img src={URL.createObjectURL(file)} alt="" className="max-h-48 rounded-xl" />}
            <input value={o.description} onChange={(e) => setO({ ...o, description: e.target.value })} maxLength={500} className={inputCls}
              placeholder={fr ? 'Que montre l’image ? (facultatif, aide l’IA : « coucher de soleil à Kinshasa, ambiance festive »)' : 'What does the picture show? (optional, helps the AI)'} />
          </div>
        )}
        {source === 'video' && (
          <div className="space-y-2">
            <select value={videoId} onChange={(e) => setVideoId(e.target.value)} className={`${inputCls} py-2`}>
              <option value="">{fr ? '— Choisir une vidéo de la Bibliothèque —' : '— Pick a Library video —'}</option>
              {videos.map((v) => <option key={v.id} value={v.id}>{v.mode === 'voiceover' ? '🎤 ' : ''}{v.title || v.id.slice(0, 8)}{v.duration ? ` · ${v.duration}s` : ''}</option>)}
            </select>
            <label className="flex items-center gap-2 text-xs text-slate-300"><input type="checkbox" checked={o.applyToVideo} onChange={(e) => setO({ ...o, applyToVideo: e.target.checked })} />
              {fr ? 'Créer aussi une nouvelle vidéo avec la musique mixée dessous' : 'Also create a new video with the music mixed underneath'}</label>
            {o.applyToVideo && <label className="flex items-center gap-2 text-xs text-slate-400">{fr ? 'Volume musique' : 'Music volume'}
              <input type="range" min={0.05} max={0.6} step={0.01} value={o.musicVolume} onChange={(e) => setO({ ...o, musicVolume: Number(e.target.value) })} /> {Math.round(o.musicVolume * 100)} %</label>}
          </div>
        )}
      </section>

      <section className={section}>
        <h2 className="text-lg font-bold text-white mb-3">2 · {fr ? 'Composer' : 'Compose'}</h2>
        <div className="flex flex-wrap gap-3 items-end mb-3">
          <label className="text-xs text-slate-400">{fr ? 'Compositeur' : 'Composer'}
            <select value={o.engine} onChange={(e) => setO({ ...o, engine: e.target.value, seconds: Math.min(o.seconds, e.target.value === 'synthia' ? 30 : 60) })} className={`${inputCls} mt-1 py-2 w-64`}>
              <option value="synthia">{fr ? 'Synthia (inclus, lent)' : 'Synthia (included, slow)'}</option>
              {replicateKeys.map((c) => <option key={c.id} value={replicateKeys.length > 1 && !c.isDefault ? `replicate:${c.id}` : 'replicate'}>Replicate MusicGen{replicateKeys.length > 1 ? ` (${c.label || `···${c.keyHint}`})` : ''} — {fr ? 'rapide' : 'fast'}</option>)}
            </select>
          </label>
          <label className="text-xs text-slate-400">{fr ? 'Durée' : 'Length'}
            <select value={o.seconds} onChange={(e) => setO({ ...o, seconds: Number(e.target.value) })} className={`${inputCls} mt-1 py-2 w-28`}>
              {[10, 15, 20, 30, ...(o.engine === 'synthia' ? [] : [45, 60])].map((s) => <option key={s} value={s}>{s} s</option>)}
            </select>
          </label>
          <label className="text-xs text-slate-400">{fr ? 'IA du brief' : 'Brief AI'}
            <select value={o.textEngine} onChange={(e) => setO({ ...o, textEngine: e.target.value })} className={`${inputCls} mt-1 py-2 w-48`}>
              <option value="synthia">Synthia</option>
              {textKeys.map((c) => <option key={c.id} value={c.provider === 'custom' ? `custom:${c.id}` : c.isDefault ? c.provider : `${c.provider}:${c.id}`}>{c.label || c.provider} · {c.textModel}</option>)}
            </select>
          </label>
        </div>
        <input value={o.hint} onChange={(e) => setO({ ...o, hint: e.target.value })} maxLength={300} className={`${inputCls} mb-3`}
          placeholder={fr ? 'Votre envie (facultatif) : « afrobeat doux », « piano triste », « épique »…' : 'Your wish (optional): "soft afrobeat", "sad piano", "epic"…'} />
        {!replicateKeys.length && <p className="text-[11px] text-slate-500 mb-3">{fr ? 'Astuce : ajoutez une clé Replicate dans Connexions IA pour composer en quelques minutes (plusieurs clés possibles).' : 'Tip: add a Replicate key in AI connections to compose in minutes (several keys allowed).'}</p>}
        <button disabled={!ready || job?.status === 'running' || job?.status === 'sending'} onClick={go} className={btnPrimary}>🎵 {fr ? 'Générer la musique' : 'Generate the music'}</button>

        {job && (
          <div className="mt-4 space-y-2 text-sm">
            {job.status === 'running' && <p className="text-slate-300">{STAGES[job.stage ?? ''] ?? '…'}</p>}
            {job.brief && <p className="text-xs text-slate-400">🎼 <span className="text-white">{job.brief.title}</span> — {job.brief.prompt} · {job.brief.bpm} BPM</p>}
            {job.status === 'failed' && <p className="text-amber-300">{fr ? 'Échec :' : 'Failed:'} {job.error}</p>}
            {job.status === 'done' && job.token && (
              <div className="space-y-2">
                <audio controls src={`/api/music/file?token=${job.token}`} className="w-full" />
                <div className="flex flex-wrap gap-2">
                  <a href={`/api/music/file?token=${job.token}&download=1`} className={btnGhost}>⬇ MP3</a>
                  <button onClick={toEditor} className={btnGhost}>🎬 {fr ? 'Utiliser dans le montage' : 'Use in the editor'}</button>
                  {job.projectId && <a href={`/${lang}/dashboard/library`} className={btnGhost}>🎞️ {fr ? 'Vidéo avec musique : Bibliothèque →' : 'Video with music: Library →'}</a>}
                </div>
                <p className="text-[11px] text-slate-500">{fr ? 'Fichier gardé 2 jours : téléchargez-le ou utilisez-le dans le montage.' : 'File kept 2 days: download it or use it in the editor.'}</p>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
