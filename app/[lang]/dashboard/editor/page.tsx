'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { PageHeader, inputCls, btnPrimary, btnGhost } from '@/components/dashboard/Shell';

type Lang = 'fr' | 'en';
interface Proj { id: string; title: string | null; status: string; outputFile: string | null; thumbFile: string | null; duration: number | null }
interface Conn { id: number; provider: string; label: string | null; isDefault: boolean; keyHint: string | null; textModel: string | null; voices?: { id: string; name: string }[] }

type Clip = { key: string; type: 'video'; videoId: string; src: string; thumb: string | null; title: string; in: number; out: number; max: number }
  | { key: string; type: 'image'; file: string; preview: string | null; duration: number };
interface TextItem { key: string; text: string; start: number; end: number; pos: 'top' | 'center' | 'bottom'; size: 's' | 'm' | 'l'; color: string; box: boolean }
type VoiceItem = { key: string; type: 'tts'; script: string; start: number; voiceEngine: string; voice: string }
  | { key: string; type: 'audio'; file: string; name: string; start: number; volume: number; preview: string | null };
interface Music { file: string; name: string; volume: number; preview: string | null }

const STORE = 'synthia-montage-v1';
const uid = () => Math.random().toString(36).slice(2, 10);
const r1 = (n: number) => Math.round(n * 10) / 10;
const clipLen = (c: Clip) => (c.type === 'image' ? c.duration : Math.max(0.3, c.out - c.in));
const ENGINE_NAMES: Record<string, string> = { openai: 'OpenAI', elevenlabs: 'ElevenLabs' };
const SIZE_PX = { s: 0.045, m: 0.065, l: 0.09 };

export default function EditorPage() {
  const { lang: l } = useParams<{ lang: string }>();
  const lang: Lang = l === 'en' ? 'en' : 'fr';
  const fr = lang === 'fr';

  // ── Data ──
  const [videos, setVideos] = useState<Proj[]>([]);
  const [conns, setConns] = useState<Conn[]>([]);
  const [synthiaVoices, setSynthiaVoices] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    fetch('/api/projects').then((r) => r.json()).then((j) => setVideos((j.projects ?? []).filter((p: Proj) => p.status === 'ready' && p.outputFile))).catch(() => {});
    fetch('/api/integrations').then((r) => r.json()).then((j) => setConns(j.connections ?? [])).catch(() => {});
    fetch('/api/voices').then((r) => r.json()).then((j) => setSynthiaVoices((j.voices ?? []).map((v: { id: string; name: string }) => ({ id: v.id, name: v.name })))).catch(() => {});
  }, []);
  const voiceKeys = useMemo(() => {
    const list = conns.filter((c) => c.provider === 'elevenlabs' || c.provider === 'openai');
    return list.map((c) => {
      const several = list.filter((x) => x.provider === c.provider).length > 1;
      return { value: several && !c.isDefault ? `${c.provider}:${c.id}` : c.provider,
        name: `${ENGINE_NAMES[c.provider]}${several ? ` (${c.label || `···${c.keyHint}`})` : ''}`, voices: c.voices ?? [] };
    });
  }, [conns]);
  const textEngines = conns.filter((c) => c.textModel);

  // ── Timeline state (autosaved in the browser) ──
  const [clips, setClips] = useState<Clip[]>([]);
  const [texts, setTexts] = useState<TextItem[]>([]);
  const [voices, setVoices] = useState<VoiceItem[]>([]);
  const [music, setMusic] = useState<Music | null>(null);
  const [cfg, setCfg] = useState({ aspect: '9:16', originalVolume: 1, fade: true, captions: 'box', title: '', lang: lang as string, engine: 'synthia' });
  const loaded = useRef(false);
  useEffect(() => {
    try {
      const s = JSON.parse(localStorage.getItem(STORE) ?? 'null');
      if (s) { setClips(s.clips ?? []); setTexts(s.texts ?? []); setVoices(s.voices ?? []); setMusic(s.music ?? null); setCfg((c) => ({ ...c, ...(s.cfg ?? {}) })); }
    } catch { /* ignore */ }
    loaded.current = true;
  }, []);
  useEffect(() => {
    if (!loaded.current) return;
    const strip = <T extends object>(o: T) => ({ ...o, preview: null });
    localStorage.setItem(STORE, JSON.stringify({ clips: clips.map(strip), texts, voices: voices.map(strip), music: music && strip(music), cfg }));
  }, [clips, texts, voices, music, cfg]);

  const total = clips.reduce((s, c) => s + clipLen(c), 0);
  const starts = clips.reduce<number[]>((a, c, i) => [...a, i ? a[i - 1] + clipLen(clips[i - 1]) : 0], []);

  // ── Upload (pictures, audio, music) ──
  const [busy, setBusy] = useState('');
  const upload = async (f: File): Promise<{ token: string; kind: string } | null> => {
    setBusy(f.name);
    const fd = new FormData(); fd.append('file', f);
    const r = await fetch('/api/montage/upload', { method: 'POST', body: fd });
    const j = await r.json().catch(() => ({}));
    setBusy('');
    if (!r.ok) { alert(j.error === 'too_large' ? (fr ? 'Fichier trop lourd (50 Mo max).' : 'File too large (50 MB max).') : (fr ? 'Format non reconnu (image JPEG/PNG/WebP ou audio).' : 'Unsupported format (JPEG/PNG/WebP picture or audio).')); return null; }
    return j;
  };
  const addVideo = (p: Proj) => setClips((c) => [...c, { key: uid(), type: 'video', videoId: p.id, src: `/api/media/stream/${p.outputFile}`,
    thumb: p.thumbFile ? `/api/media/stream/${p.thumbFile}` : null, title: p.title || p.id.slice(0, 8), in: 0, out: Math.min(p.duration ?? 10, 600), max: p.duration ?? 600 }]);
  const addImage = async (f: File) => { const u = await upload(f); if (u?.kind === 'image') setClips((c) => [...c, { key: uid(), type: 'image', file: u.token, preview: URL.createObjectURL(f), duration: 3 }]); };
  const addAudioVoice = async (f: File) => { const u = await upload(f); if (u?.kind === 'audio') setVoices((v) => [...v, { key: uid(), type: 'audio', file: u.token, name: f.name, start: 0, volume: 1, preview: URL.createObjectURL(f) }]); };
  const addMusic = async (f: File) => { const u = await upload(f); if (u?.kind === 'audio') setMusic({ file: u.token, name: f.name, volume: 0.15, preview: URL.createObjectURL(f) }); };

  // microphone → audio voice track
  const rec = useRef<MediaRecorder | null>(null);
  const [recording, setRecording] = useState(false);
  const toggleRec = async () => {
    if (recording) { rec.current?.stop(); setRecording(false); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mr = new MediaRecorder(stream); const parts: Blob[] = [];
      mr.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
      mr.onstop = () => { stream.getTracks().forEach((t) => t.stop()); const type = mr.mimeType || 'audio/webm';
        void addAudioVoice(new File(parts, `${fr ? 'ma-voix' : 'my-voice'}.${type.includes('ogg') ? 'ogg' : 'webm'}`, { type })); };
      mr.start(); rec.current = mr; setRecording(true);
    } catch { alert(fr ? 'Micro inaccessible : autorisez-le dans le navigateur.' : 'Microphone unavailable: allow it in the browser.'); }
  };

  // ── Helpers ──
  const move = <T,>(list: T[], i: number, d: number) => { const j = i + d; if (j < 0 || j >= list.length) return list; const n = [...list]; [n[i], n[j]] = [n[j], n[i]]; return n; };
  const patchClip = (k: string, p: Partial<Clip>) => setClips((c) => c.map((x) => (x.key === k ? ({ ...x, ...p } as Clip) : x)));
  const patchText = (k: string, p: Partial<TextItem>) => setTexts((t) => t.map((x) => (x.key === k ? { ...x, ...p } : x)));
  const patchVoice = (k: string, p: Partial<VoiceItem>) => setVoices((v) => v.map((x) => (x.key === k ? ({ ...x, ...p } as VoiceItem) : x)));

  // ── Preview player (clips in order, texts on top) ──
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const vid = useRef<HTMLVideoElement>(null);
  const raf = useRef<number | null>(null);
  const last = useRef(0);
  const at = (time: number) => { let i = starts.findIndex((s, k) => time >= s && time < s + clipLen(clips[k])); if (i < 0) i = clips.length - 1; return { i, local: time - (starts[i] ?? 0) }; };
  const cur = clips.length ? at(Math.min(t, Math.max(0, total - 0.01))) : null;
  const curClip = cur ? clips[cur.i] : null;
  useEffect(() => {
    const v = vid.current;
    if (!v || curClip?.type !== 'video') return;
    const want = curClip.in + (cur?.local ?? 0);
    if (Math.abs(v.currentTime - want) > 0.35) v.currentTime = want;
    if (playing && v.paused) v.play().catch(() => {});
    if (!playing && !v.paused) v.pause();
  }, [curClip?.key, t, playing]); // eslint-disable-line react-hooks/exhaustive-deps
  const tick = useCallback((now: number) => {
    const dt = (now - last.current) / 1000; last.current = now;
    setT((x) => { const n = x + dt; if (n >= total) { setPlaying(false); return 0; } return n; });
    raf.current = requestAnimationFrame(tick);
  }, [total]);
  useEffect(() => {
    if (playing) { last.current = performance.now(); raf.current = requestAnimationFrame(tick); }
    return () => { if (raf.current) cancelAnimationFrame(raf.current); };
  }, [playing, tick]);
  const box = cfg.aspect === '16:9' ? 'aspect-video w-full' : cfg.aspect === '1:1' ? 'aspect-square w-4/5' : 'aspect-[9/16] w-3/5';
  const viewW = cfg.aspect === '16:9' ? 1920 : 1080;

  // ── AI script for a voice (viral rewrite) ──
  const viral = async (v: Extract<VoiceItem, { type: 'tts' }>) => {
    if (v.script.trim().length < 3) return;
    setBusy(fr ? 'écriture…' : 'writing…');
    const r = await fetch('/api/voiceover/script', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: v.script, lang: cfg.lang, seconds: Math.max(10, Math.round(total || 30)), engine: cfg.engine, style: 'punchy' }) });
    const j = await r.json().catch(() => ({}));
    setBusy('');
    if (r.ok) patchVoice(v.key, { script: j.script }); else alert(fr ? 'L’IA n’a pas répondu.' : 'The AI did not answer.');
  };

  // ── AI music composed from the edit (voices + texts) ──
  const [musicJob, setMusicJob] = useState<string>('');
  const genMusic = async (engine: string) => {
    const material = [...voices.map((v) => (v.type === 'tts' ? v.script : '')), ...texts.map((x) => x.text), cfg.title].filter(Boolean).join('\n');
    if (material.trim().length < 3) { alert(fr ? 'Ajoutez d’abord une voix IA ou des textes : la musique est composée à partir d’eux.' : 'Add an AI voice or texts first: the music is composed from them.'); return; }
    setMusicJob(fr ? 'Analyse…' : 'Analysing…');
    const r = await fetch('/api/music/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'text', text: material, seconds: Math.round(Math.min(engine === 'synthia' ? 30 : 60, Math.max(10, total || 30))), engine, textEngine: cfg.engine }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setMusicJob(''); alert(j.error); return; }
    setMusicJob(engine === 'synthia' ? (fr ? 'Composition (30 à 90 min sur le serveur)…' : 'Composing (30 to 90 min on the server)…') : (fr ? 'Composition (1 à 5 min)…' : 'Composing (1 to 5 min)…'));
    const timer = setInterval(async () => {
      const s = await fetch(`/api/music/generate?id=${j.id}`).then((x) => x.json()).catch(() => null);
      if (!s || s.status === 'running') return;
      clearInterval(timer); setMusicJob('');
      if (s.status === 'done' && s.token) setMusic({ file: s.token, name: `🎵 ${s.brief?.title || 'Musique IA'}`, volume: 0.15, preview: null });
      else alert(`${fr ? 'Musique : échec' : 'Music failed'} ${s.error ?? ''}`);
    }, 5000);
  };
  const replicateKey = conns.find((c) => c.provider === 'replicate');

  // ── Render ──
  const [out, setOut] = useState<{ id?: string; status: string; error?: string } | null>(null);
  const ERR: Record<string, string> = {
    no_clips: fr ? 'Ajoutez au moins un clip.' : 'Add at least one clip.', video_not_ready: fr ? 'Une vidéo n’est plus disponible.' : 'A video is no longer available.',
    too_long: fr ? 'Montage trop long (10 min max).' : 'Edit too long (10 min max).', image_expired: fr ? 'Une image a expiré : renvoyez-la.' : 'A picture expired: upload it again.',
    audio_expired: fr ? 'Un audio a expiré : renvoyez-le.' : 'An audio file expired: upload it again.', bad_voice: fr ? 'Choisissez une voix pour chaque piste.' : 'Pick a voice for each track.',
    not_connected: fr ? 'Clé voix non connectée.' : 'Voice key not connected.', quota_exceeded: fr ? 'Quota mensuel atteint.' : 'Monthly quota reached.',
    rate_limited: fr ? 'Trop de rendus, réessayez plus tard.' : 'Too many renders, retry later.',
  };
  const renderIt = async () => {
    setOut({ status: 'sending' });
    const body = {
      ...cfg, music: music && { file: music.file, volume: music.volume },
      clips: clips.map((c) => (c.type === 'video' ? { type: 'video', videoId: c.videoId, in: c.in, out: c.out } : { type: 'image', file: c.file, duration: c.duration })),
      texts: texts.map(({ key: _k, ...x }) => x),
      voices: voices.map((v) => (v.type === 'audio' ? { type: 'audio', file: v.file, start: v.start, volume: v.volume }
        : { type: 'tts', script: v.script, start: v.start, ...(v.voiceEngine === 'synthia' ? { voiceId: v.voice || undefined } : { voiceEngine: v.voiceEngine, voice: v.voice }) })),
    };
    const r = await fetch('/api/montage/render', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-lang': lang }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setOut({ status: 'failed', error: ERR[j.code ?? j.error] ?? j.error }); return; }
    setOut({ id: j.id, status: 'rendering' });
    const timer = setInterval(async () => {
      const p = await fetch(`/api/projects/${j.id}`).then((x) => x.json()).catch(() => null);
      const q = p?.project ?? p;
      if (!q?.status) return;
      setOut({ id: j.id, status: q.status, error: q.error ?? undefined });
      if (q.status === 'ready' || q.status === 'failed') clearInterval(timer);
    }, 5000);
  };

  const card = 'rounded-3xl border border-[#2A2A45] bg-[#101024] p-4 sm:p-5';
  const small = `${inputCls} py-1.5 px-2 text-xs`;
  const pct = (x: number) => `${total ? (x / total) * 100 : 0}%`;
  const voiceLen = (v: VoiceItem) => (v.type === 'tts' ? v.script.split(/\s+/).filter(Boolean).length / 2.5 : 5);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
      <PageHeader title={fr ? 'Studio de montage' : 'Editing studio'}
        subtitle={fr ? 'Assemblez vos vidéos et images, ajoutez des textes, des voix (IA, votre micro ou un fichier) et une musique. Synthia monte le tout, avec sous-titres et contrôle qualité.'
          : 'Put your videos and pictures together, add texts, voices (AI, your mic or a file) and music. Synthia edits it all, with captions and quality control.'} />

      <div className="grid lg:grid-cols-[260px_1fr_320px] gap-4">
        {/* Media bin */}
        <div className={`${card} space-y-3 lg:max-h-[80vh] lg:overflow-y-auto`}>
          <div className="text-sm font-semibold text-white">📁 {fr ? 'Médias' : 'Media'}</div>
          <label className={`${btnGhost} block text-center cursor-pointer`}>🖼️ {fr ? 'Ajouter une image' : 'Add a picture'}
            <input type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void addImage(f); e.target.value = ''; }} /></label>
          {busy && <p className="text-[11px] text-slate-400">⏳ {busy}</p>}
          <div className="text-xs text-slate-400">{fr ? 'Vidéos de la Bibliothèque' : 'Library videos'}</div>
          {!videos.length && <p className="text-[11px] text-slate-500">{fr ? 'Aucune vidéo prête. Importez-en depuis Connexions IA ou créez-en dans le Studio.' : 'No ready video. Import some from AI connections or make some in the Studio.'}</p>}
          {videos.map((v) => (
            <button key={v.id} onClick={() => addVideo(v)} className="w-full flex items-center gap-2 rounded-xl bg-black/20 hover:bg-violet-500/10 p-2 text-left">
              {v.thumbFile ? <img src={`/api/media/stream/${v.thumbFile}`} alt="" className="w-10 h-14 object-cover rounded" /> : <span className="w-10 h-14 rounded bg-white/5" />}
              <span className="min-w-0 flex-1"><span className="block text-xs text-white truncate">{v.title || v.id.slice(0, 8)}</span>
                <span className="text-[10px] text-slate-500">{v.duration ?? '?'} s</span></span>
              <span className="text-violet-300 text-lg">＋</span>
            </button>
          ))}
        </div>

        {/* Preview + timeline */}
        <div className="space-y-4 min-w-0">
          <div className={`${card} flex flex-col items-center`}>
            <div className={`relative ${box} max-h-[52vh] bg-black rounded-2xl overflow-hidden`} style={{ containerType: 'inline-size' }}>
              {curClip?.type === 'video' && <video ref={vid} src={curClip.src} muted playsInline className="absolute inset-0 w-full h-full object-cover" />}
              {curClip?.type === 'image' && (curClip.preview ? <img src={curClip.preview} alt="" className="absolute inset-0 w-full h-full object-cover" />
                : <div className="absolute inset-0 flex items-center justify-center text-slate-500 text-xs">🖼️ {fr ? 'image' : 'picture'}</div>)}
              {!curClip && <div className="absolute inset-0 flex items-center justify-center text-slate-500 text-sm p-6 text-center">{fr ? 'Ajoutez des vidéos ou des images depuis la colonne Médias.' : 'Add videos or pictures from the Media column.'}</div>}
              {texts.filter((x) => t >= x.start && t < x.end).map((x) => (
                <div key={x.key} className="absolute left-[7%] right-[7%] text-center font-bold leading-tight whitespace-pre-wrap"
                  style={{ top: x.pos === 'top' ? '10%' : x.pos === 'center' ? '50%' : undefined, bottom: x.pos === 'bottom' ? '24%' : undefined,
                    transform: x.pos === 'center' ? 'translateY(-50%)' : undefined, color: x.color, fontSize: `${SIZE_PX[x.size] * 100 * (viewW === 1920 ? 1 : 1)}cqw`,
                    textShadow: x.box ? undefined : '0 0 4px #000, 0 0 2px #000' }}>
                  <span style={x.box ? { background: 'rgba(0,0,0,.55)', padding: '0.15em 0.35em', boxDecorationBreak: 'clone', WebkitBoxDecorationBreak: 'clone' } : undefined}>{x.text}</span>
                </div>
              ))}
            </div>
            <div className="flex items-center gap-3 mt-3 w-full">
              <button disabled={!clips.length} onClick={() => setPlaying((p) => !p)} className={btnGhost}>{playing ? '⏸' : '▶'}</button>
              <span className="text-xs text-slate-400 tabular-nums">{r1(t)} / {r1(total)} s</span>
              <span className="text-[11px] text-slate-500 ml-auto">{fr ? 'Aperçu muet ; le son est mixé au rendu.' : 'Silent preview; sound is mixed at render.'}</span>
            </div>
          </div>

          {/* Timeline bars */}
          <div className={card}>
            <div className="relative h-24 select-none cursor-pointer" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setT(Math.max(0, Math.min(total, ((e.clientX - r.left) / r.width) * total))); }}>
              <div className="absolute inset-x-0 top-0 h-8 flex rounded-lg overflow-hidden bg-white/5">
                {clips.map((c, i) => <div key={c.key} style={{ width: pct(clipLen(c)) }} className={`h-full border-r border-black/40 text-[10px] text-white px-1 truncate flex items-center ${i % 2 ? 'bg-violet-700/70' : 'bg-violet-500/70'}`}>
                  {c.type === 'video' ? `🎬 ${c.title}` : '🖼️'}</div>)}
              </div>
              <div className="absolute inset-x-0 top-9 h-6">
                {texts.map((x) => <div key={x.key} style={{ left: pct(x.start), width: pct(Math.max(0.2, Math.min(x.end, total) - x.start)) }} className="absolute h-full rounded bg-amber-500/60 text-[10px] text-black px-1 truncate">T {x.text}</div>)}
              </div>
              <div className="absolute inset-x-0 top-16 h-6">
                {voices.map((v) => <div key={v.key} style={{ left: pct(v.start), width: pct(Math.min(voiceLen(v), Math.max(0.2, total - v.start))) }} className="absolute h-full rounded bg-emerald-500/60 text-[10px] text-black px-1 truncate">🎙 {v.type === 'tts' ? v.script.slice(0, 30) : v.name}</div>)}
              </div>
              <div className="absolute top-0 bottom-0 w-0.5 bg-pink-400" style={{ left: pct(Math.min(t, total)) }} />
            </div>
            <div className="flex gap-3 text-[10px] text-slate-500 mt-1"><span>🟪 {fr ? 'clips' : 'clips'}</span><span>🟧 {fr ? 'textes' : 'texts'}</span><span>🟩 {fr ? 'voix' : 'voices'}</span></div>
          </div>

          {/* Clips */}
          <div className={card}>
            <div className="text-sm font-semibold text-white mb-2">🎞️ {fr ? 'Clips (dans l’ordre)' : 'Clips (in order)'}</div>
            {!clips.length && <p className="text-xs text-slate-500">—</p>}
            <div className="space-y-2">
              {clips.map((c, i) => (
                <div key={c.key} className="flex flex-wrap items-center gap-2 rounded-xl bg-black/20 p-2 text-xs">
                  <span className="text-slate-500 w-5">{i + 1}</span>
                  {c.type === 'video' ? (<>
                    <span className="text-white truncate max-w-[10rem]">🎬 {c.title}</span>
                    <label className="text-slate-400">{fr ? 'début' : 'in'} <input type="number" step={0.1} min={0} max={c.out - 0.3} value={c.in} onChange={(e) => patchClip(c.key, { in: Math.max(0, Math.min(Number(e.target.value), c.out - 0.3)) })} className={`${small} w-20 inline-block`} /></label>
                    <label className="text-slate-400">{fr ? 'fin' : 'out'} <input type="number" step={0.1} min={c.in + 0.3} max={c.max} value={c.out} onChange={(e) => patchClip(c.key, { out: Math.min(c.max, Math.max(Number(e.target.value), c.in + 0.3)) })} className={`${small} w-20 inline-block`} /></label>
                  </>) : (<>
                    <span className="text-white">🖼️ {fr ? 'Image' : 'Picture'}</span>
                    <label className="text-slate-400">{fr ? 'durée' : 'length'} <input type="number" step={0.5} min={0.5} max={60} value={c.duration} onChange={(e) => patchClip(c.key, { duration: Math.max(0.5, Math.min(60, Number(e.target.value))) })} className={`${small} w-20 inline-block`} /></label>
                  </>)}
                  <span className="text-slate-500">{r1(clipLen(c))} s</span>
                  <span className="ml-auto flex gap-1">
                    <button onClick={() => setClips((x) => move(x, i, -1))} className={btnGhost}>↑</button>
                    <button onClick={() => setClips((x) => move(x, i, 1))} className={btnGhost}>↓</button>
                    <button onClick={() => setClips((x) => x.filter((y) => y.key !== c.key))} className={`${btnGhost} hover:border-red-500`}>✕</button>
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Inspector: texts, voices, music, settings */}
        <div className="space-y-4 lg:max-h-[80vh] lg:overflow-y-auto">
          <div className={card}>
            <div className="flex items-center mb-2"><span className="text-sm font-semibold text-white">🔤 {fr ? 'Textes' : 'Texts'}</span>
              <button onClick={() => setTexts((x) => [...x, { key: uid(), text: fr ? 'Votre texte' : 'Your text', start: r1(t), end: r1(Math.min(t + 3, Math.max(total, 3))), pos: 'center', size: 'm', color: '#FFFFFF', box: true }])} className={`${btnGhost} ml-auto`}>＋ {fr ? 'au curseur' : 'at cursor'}</button></div>
            <div className="space-y-2">
              {texts.map((x) => (
                <div key={x.key} className="rounded-xl bg-black/20 p-2 space-y-1.5">
                  <textarea value={x.text} maxLength={200} rows={2} onChange={(e) => patchText(x.key, { text: e.target.value })} className={small} />
                  <div className="flex flex-wrap gap-1.5 items-center text-[11px] text-slate-400">
                    <input type="number" step={0.1} min={0} value={x.start} onChange={(e) => patchText(x.key, { start: Math.max(0, Number(e.target.value)) })} className={`${small} w-16`} title={fr ? 'début (s)' : 'start (s)'} />→
                    <input type="number" step={0.1} min={0} value={x.end} onChange={(e) => patchText(x.key, { end: Math.max(x.start + 0.2, Number(e.target.value)) })} className={`${small} w-16`} title={fr ? 'fin (s)' : 'end (s)'} />
                    <select value={x.pos} onChange={(e) => patchText(x.key, { pos: e.target.value as TextItem['pos'] })} className={`${small} w-20`}>
                      <option value="top">{fr ? 'haut' : 'top'}</option><option value="center">{fr ? 'centre' : 'center'}</option><option value="bottom">{fr ? 'bas' : 'bottom'}</option></select>
                    <select value={x.size} onChange={(e) => patchText(x.key, { size: e.target.value as TextItem['size'] })} className={`${small} w-14`}><option value="s">S</option><option value="m">M</option><option value="l">L</option></select>
                    <input type="color" value={x.color} onChange={(e) => patchText(x.key, { color: e.target.value.toUpperCase() })} className="w-7 h-7 bg-transparent" />
                    <label className="flex items-center gap-1"><input type="checkbox" checked={x.box} onChange={(e) => patchText(x.key, { box: e.target.checked })} />{fr ? 'fond' : 'box'}</label>
                    <button onClick={() => setTexts((y) => y.filter((z) => z.key !== x.key))} className="ml-auto text-slate-500 hover:text-red-300">✕</button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className={card}>
            <div className="text-sm font-semibold text-white mb-2">🎙️ {fr ? 'Voix' : 'Voices'}</div>
            <div className="flex flex-wrap gap-1.5 mb-2">
              <button onClick={() => setVoices((v) => [...v, { key: uid(), type: 'tts', script: '', start: r1(t), voiceEngine: 'synthia', voice: '' }])} className={btnGhost}>＋ {fr ? 'Voix IA' : 'AI voice'}</button>
              <button onClick={toggleRec} className={`${btnGhost} ${recording ? 'border-red-500 text-red-300' : ''}`}>{recording ? `⏹ ${fr ? 'Arrêter' : 'Stop'}` : `⏺ ${fr ? 'Micro' : 'Mic'}`}</button>
              <label className={`${btnGhost} cursor-pointer`}>📎 {fr ? 'Fichier audio' : 'Audio file'}
                <input type="file" accept="audio/*,.m4a,.mp3,.wav,.ogg,.webm,.flac" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void addAudioVoice(f); e.target.value = ''; }} /></label>
            </div>
            <div className="space-y-2">
              {voices.map((v) => (
                <div key={v.key} className="rounded-xl bg-black/20 p-2 space-y-1.5 text-[11px] text-slate-400">
                  {v.type === 'tts' ? (<>
                    <textarea value={v.script} rows={4} maxLength={5000} onChange={(e) => patchVoice(v.key, { script: e.target.value })} className={small}
                      placeholder={fr ? 'Texte lu par la voix (ou une idée, puis ✨)' : 'Text read by the voice (or an idea, then ✨)'} />
                    <div className="flex flex-wrap gap-1.5 items-center">
                      <select value={v.voiceEngine} onChange={(e) => { const k = voiceKeys.find((x) => x.value === e.target.value); patchVoice(v.key, { voiceEngine: e.target.value, voice: k?.voices[0]?.id ?? '' }); }} className={`${small} w-28`}>
                        <option value="synthia">Synthia</option>{voiceKeys.map((k) => <option key={k.value} value={k.value}>{k.name}</option>)}</select>
                      <select value={v.voice} onChange={(e) => patchVoice(v.key, { voice: e.target.value })} className={`${small} w-28`}>
                        {v.voiceEngine === 'synthia' && <option value="">{fr ? 'par défaut' : 'default'}</option>}
                        {(v.voiceEngine === 'synthia' ? synthiaVoices : voiceKeys.find((k) => k.value === v.voiceEngine)?.voices ?? []).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                      </select>
                      <button onClick={() => viral(v)} className={btnGhost} title={fr ? 'Rendre viral avec l’IA' : 'Make it viral with AI'}>✨</button>
                    </div>
                  </>) : (<>
                    <div className="text-white truncate">🎤 {v.name}</div>
                    {v.preview && <audio controls src={v.preview} className="w-full h-8" />}
                    <label className="flex items-center gap-1">{fr ? 'volume' : 'volume'} <input type="range" min={0} max={2} step={0.1} value={v.volume} onChange={(e) => patchVoice(v.key, { volume: Number(e.target.value) })} /></label>
                  </>)}
                  <div className="flex items-center gap-1.5">{fr ? 'commence à' : 'starts at'}
                    <input type="number" step={0.1} min={0} value={v.start} onChange={(e) => patchVoice(v.key, { start: Math.max(0, Number(e.target.value)) })} className={`${small} w-16`} /> s
                    <button onClick={() => setVoices((y) => y.filter((z) => z.key !== v.key))} className="ml-auto text-slate-500 hover:text-red-300">✕</button></div>
                </div>
              ))}
            </div>
          </div>

          <div className={card}>
            <div className="text-sm font-semibold text-white mb-2">🎵 {fr ? 'Musique' : 'Music'}</div>
            {music ? (
              <div className="space-y-1.5 text-[11px] text-slate-400">
                <div className="text-white truncate">{music.name}</div>
                {(music.preview || music.file.endsWith('.mp3')) && <audio controls src={music.preview ?? `/api/music/file?token=${music.file}`} className="w-full h-8" />}
                <label className="flex items-center gap-2">{fr ? 'volume' : 'volume'} <input type="range" min={0} max={1} step={0.05} value={music.volume} onChange={(e) => setMusic({ ...music, volume: Number(e.target.value) })} /> {Math.round(music.volume * 100)} %</label>
                <button onClick={() => setMusic(null)} className="text-slate-500 hover:text-red-300">✕ {fr ? 'retirer' : 'remove'}</button>
              </div>
            ) : (
              <label className={`${btnGhost} block text-center cursor-pointer`}>＋ {fr ? 'Ajouter une musique' : 'Add music'}
                <input type="file" accept="audio/*,.mp3,.wav,.m4a,.ogg" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void addMusic(f); e.target.value = ''; }} /></label>
            )}
            <div className="mt-2 space-y-1">
              {musicJob ? <p className="text-[11px] text-slate-300">⏳ {musicJob}</p> : (<>
                <button onClick={() => genMusic(replicateKey ? 'replicate' : 'synthia')} className={`${btnGhost} w-full`}>✨ {fr ? 'Composer une musique pour ce montage' : 'Compose music for this edit'}{replicateKey ? ' (Replicate)' : ''}</button>
                <a href={`/${lang}/dashboard/music`} className="block text-[11px] text-violet-400">{fr ? 'Depuis une image, une vidéo ou une voix →' : 'From a picture, a video or a voice →'}</a>
              </>)}
            </div>
            <p className="text-[10px] text-slate-500 mt-2">{fr ? 'Utilisez une musique dont vous avez les droits.' : 'Use music you have the rights to.'}</p>
          </div>

          <div className={`${card} space-y-2 text-xs text-slate-400`}>
            <div className="text-sm font-semibold text-white">⚙️ {fr ? 'Réglages et rendu' : 'Settings and render'}</div>
            <input value={cfg.title} maxLength={120} onChange={(e) => setCfg({ ...cfg, title: e.target.value })} placeholder={fr ? 'Titre de la vidéo' : 'Video title'} className={small} />
            <div className="grid grid-cols-2 gap-2">
              <label>Format<select value={cfg.aspect} onChange={(e) => setCfg({ ...cfg, aspect: e.target.value })} className={`${small} mt-1`}>
                <option value="9:16">9:16</option><option value="16:9">16:9</option><option value="1:1">1:1</option></select></label>
              <label>{fr ? 'Langue' : 'Language'}<select value={cfg.lang} onChange={(e) => setCfg({ ...cfg, lang: e.target.value })} className={`${small} mt-1`}>
                {['fr', 'en', 'es', 'pt', 'de', 'it', 'sw', 'ar'].map((x) => <option key={x}>{x}</option>)}</select></label>
              <label>{fr ? 'Sous-titres auto' : 'Auto captions'}<select value={cfg.captions} onChange={(e) => setCfg({ ...cfg, captions: e.target.value })} className={`${small} mt-1`}>
                <option value="box">Box</option><option value="bold">Bold</option><option value="neon">Neon</option><option value="minimal">Minimal</option><option value="none">{fr ? 'Aucun' : 'None'}</option></select></label>
              <label>{fr ? 'IA (relecture, ✨)' : 'AI (proofread, ✨)'}<select value={cfg.engine} onChange={(e) => setCfg({ ...cfg, engine: e.target.value })} className={`${small} mt-1`}>
                <option value="synthia">Synthia</option>{textEngines.map((c) => <option key={c.id} value={c.provider === 'custom' ? `custom:${c.id}` : c.isDefault ? c.provider : `${c.provider}:${c.id}`}>{c.label || c.provider}</option>)}</select></label>
            </div>
            <label className="flex items-center gap-2">{fr ? 'Son des clips' : 'Clip sound'} <input type="range" min={0} max={1.5} step={0.05} value={cfg.originalVolume} onChange={(e) => setCfg({ ...cfg, originalVolume: Number(e.target.value) })} /> {Math.round(cfg.originalVolume * 100)} %</label>
            <label className="flex items-center gap-2"><input type="checkbox" checked={cfg.fade} onChange={(e) => setCfg({ ...cfg, fade: e.target.checked })} /> {fr ? 'Fondus entre les clips' : 'Fades between clips'}</label>
            <button disabled={!clips.length || out?.status === 'rendering' || out?.status === 'sending'} onClick={renderIt} className={`${btnPrimary} w-full`}>🎬 {fr ? 'Monter la vidéo' : 'Render the video'}</button>
            {out && (
              <p className={out.status === 'failed' ? 'text-amber-300' : 'text-slate-300'}>
                {out.status === 'sending' && (fr ? 'Envoi…' : 'Sending…')}
                {out.status === 'rendering' && (fr ? '⏳ Relecture, voix, contrôle qualité puis montage… vous pouvez quitter la page.' : '⏳ Proofreading, voices, quality check, then editing… you can leave the page.')}
                {out.status === 'ready' && <>✓ {fr ? 'Prête ! Approuvez-la dans la Bibliothèque.' : 'Ready! Approve it in the Library.'} <a href={`/${lang}/dashboard/library`} className="text-violet-400">{fr ? 'Bibliothèque →' : 'Library →'}</a></>}
                {out.status === 'failed' && <>{fr ? 'Échec :' : 'Failed:'} {out.error}</>}
              </p>
            )}
            <button onClick={() => { if (confirm(fr ? 'Tout effacer ?' : 'Clear everything?')) { setClips([]); setTexts([]); setVoices([]); setMusic(null); setT(0); } }} className="text-[11px] text-slate-500 hover:text-red-300">{fr ? 'Nouveau montage' : 'New edit'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
