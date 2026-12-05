'use client';

import { useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { PageHeader, inputCls, btnPrimary, btnGhost } from '@/components/dashboard/Shell';

type Lang = 'fr' | 'en';
interface Proj { id: string; title: string | null; status: string; outputFile: string | null; thumbFile: string | null; duration: number | null }
interface Conn { provider: string; videoModels: string[] }
type St = { id?: string; status?: string; error?: string } | null;

/** Camera presets, with the CSS animation used for the live preview of each move. */
const EFFECTS: { id: string; icon: string; fr: string; en: string; dfr: string; den: string; anim: string }[] = [
  { id: 'zoom_in', icon: '🔍', fr: 'Zoom avant', en: 'Zoom in', dfr: 'La caméra s’approche doucement', den: 'Slow push towards the subject', anim: 'cam-zoomin' },
  { id: 'zoom_out', icon: '🔭', fr: 'Zoom arrière', en: 'Zoom out', dfr: 'Révèle la scène', den: 'Pulls back to reveal the scene', anim: 'cam-zoomout' },
  { id: 'pan_left', icon: '⬅️', fr: 'Panoramique gauche', en: 'Pan left', dfr: 'Glisse vers la gauche', den: 'Slides to the left', anim: 'cam-panleft' },
  { id: 'pan_right', icon: '➡️', fr: 'Panoramique droite', en: 'Pan right', dfr: 'Glisse vers la droite', den: 'Slides to the right', anim: 'cam-panright' },
  { id: 'tilt_up', icon: '⬆️', fr: 'Montée', en: 'Tilt up', dfr: 'Remonte le long du sujet', den: 'Travels up the subject', anim: 'cam-tiltup' },
  { id: 'tilt_down', icon: '⬇️', fr: 'Descente', en: 'Tilt down', dfr: 'Descend le long du sujet', den: 'Travels down the subject', anim: 'cam-tiltdown' },
  { id: 'ken_burns', icon: '🎞️', fr: 'Ken Burns', en: 'Ken Burns', dfr: 'Zoom + glissement en diagonale', den: 'Zoom + diagonal drift', anim: 'cam-kenburns' },
  { id: 'crash_zoom', icon: '💥', fr: 'Crash zoom', en: 'Crash zoom', dfr: 'Coup de zoom rapide, effet choc', den: 'Fast punch-in, high impact', anim: 'cam-crash' },
  { id: 'handheld', icon: '🤳', fr: 'Caméra à l’épaule', en: 'Handheld', dfr: 'Léger tremblé naturel', den: 'Natural micro-shake', anim: 'cam-handheld' },
  { id: 'pulse', icon: '🥁', fr: 'Pulsation (beat)', en: 'Beat pulse', dfr: 'Petit zoom sur chaque temps (120 BPM)', den: 'Small punch on every beat (120 BPM)', anim: 'cam-pulse' },
  { id: 'vertigo', icon: '🌀', fr: 'Vertigo', en: 'Vertigo', dfr: 'Poussée qui « respire », effet dolly zoom', den: 'Breathing push, dolly-zoom feel', anim: 'cam-vertigo' },
];

const CSS = `
@keyframes cam-zoomin{from{transform:scale(1)}to{transform:scale(1.3)}}
@keyframes cam-zoomout{from{transform:scale(1.3)}to{transform:scale(1)}}
@keyframes cam-panleft{from{transform:scale(1.2) translateX(8%)}to{transform:scale(1.2) translateX(-8%)}}
@keyframes cam-panright{from{transform:scale(1.2) translateX(-8%)}to{transform:scale(1.2) translateX(8%)}}
@keyframes cam-tiltup{from{transform:scale(1.2) translateY(8%)}to{transform:scale(1.2) translateY(-8%)}}
@keyframes cam-tiltdown{from{transform:scale(1.2) translateY(-8%)}to{transform:scale(1.2) translateY(8%)}}
@keyframes cam-kenburns{from{transform:scale(1) translate(3%,-3%)}to{transform:scale(1.22) translate(-4%,3%)}}
@keyframes cam-crash{0%{transform:scale(1)}12%{transform:scale(1.45)}100%{transform:scale(1.5)}}
@keyframes cam-handheld{0%,100%{transform:scale(1.08) translate(0,0)}20%{transform:scale(1.08) translate(1%,-.8%)}40%{transform:scale(1.08) translate(-.8%,.6%)}60%{transform:scale(1.08) translate(.6%,1%)}80%{transform:scale(1.08) translate(-1%,-.4%)}}
@keyframes cam-pulse{0%{transform:scale(1.07)}30%,100%{transform:scale(1)}}
@keyframes cam-vertigo{0%{transform:scale(1)}50%{transform:scale(1.1) translateX(1%)}100%{transform:scale(1.35)}}
.cam-prev{animation-duration:3s;animation-iteration-count:infinite;animation-timing-function:ease-in-out}
.cam-prev.cam-pulse{animation-duration:.5s;animation-timing-function:ease-out}
.cam-prev.cam-handheld{animation-duration:1.6s}
@media (prefers-reduced-motion: reduce){.cam-prev{animation:none!important}}
`;

const PREVIEW_BG = 'linear-gradient(135deg,#7c3aed 0%,#db2777 45%,#f59e0b 100%)';

export default function MotionPage() {
  const { lang: l } = useParams<{ lang: string }>();
  const lang: Lang = l === 'en' ? 'en' : 'fr';
  const fr = lang === 'fr';

  const [videos, setVideos] = useState<Proj[]>([]);
  const [conns, setConns] = useState<Conn[]>([]);
  useEffect(() => {
    fetch('/api/projects').then((r) => r.json()).then((j) => setVideos((j.projects ?? []).filter((p: Proj) => p.status === 'ready' && p.outputFile))).catch(() => {});
    fetch('/api/integrations').then((r) => r.json()).then((j) => setConns(j.connections ?? [])).catch(() => {});
  }, []);

  const timers = useRef<ReturnType<typeof setInterval>[]>([]);
  useEffect(() => () => timers.current.forEach(clearInterval), []);
  const follow = (id: string, set: (s: St) => void) => {
    const t = setInterval(async () => {
      const j = await fetch(`/api/projects/${id}`).then((r) => r.json()).catch(() => null);
      const p = j?.project ?? j;
      if (!p?.status) return;
      set({ id, status: p.status, error: p.error ?? undefined });
      if (p.status === 'ready' || p.status === 'failed') clearInterval(t);
    }, 4000);
    timers.current.push(t);
  };
  const errText = (e?: string) => (({
    too_large: fr ? 'Image trop lourde (20 Mo max).' : 'Image too large (20 MB max).',
    not_an_image: fr ? 'Ce fichier n’est pas une image JPEG, PNG ou WebP.' : 'Not a JPEG, PNG or WebP image.',
    source_required: fr ? 'Choisissez une image ou une vidéo.' : 'Pick an image or a video.',
    rate_limited: fr ? 'Trop de rendus, réessayez dans un moment.' : 'Too many renders, retry later.',
    quota_exceeded: fr ? 'Quota mensuel atteint.' : 'Monthly quota reached.',
  } as Record<string, string>)[e ?? ''] ?? e);
  const statusText = (s?: string) => ({ sending: fr ? 'Envoi…' : 'Sending…',
    rendering: fr ? '⏳ Rendu en cours… vous pouvez quitter la page, la vidéo arrivera dans la Bibliothèque.' : '⏳ Rendering… you can leave, the video will land in the Library.',
    ready: fr ? '✓ Prête ! Regardez-la et approuvez-la dans la Bibliothèque avant de la publier.' : '✓ Ready! Watch and approve it in the Library before publishing.',
    failed: fr ? 'Échec :' : 'Failed:' } as Record<string, string>)[s ?? ''] ?? s;

  // ── 1. Camera effects ──
  const [srcKind, setSrcKind] = useState<'image' | 'video'>('image');
  const [image, setImage] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => { if (!image) { setPreview(null); return; } const u = URL.createObjectURL(image); setPreview(u); return () => URL.revokeObjectURL(u); }, [image]);
  const [videoId, setVideoId] = useState('');
  const [cam, setCam] = useState({ effect: 'zoom_in', aspect: '9:16', duration: 6, strength: 1, title: '' });
  const [camState, setCamState] = useState<St>(null);
  const selectedVideo = videos.find((v) => v.id === videoId);
  const camReady = srcKind === 'image' ? Boolean(image) : Boolean(videoId);
  const runCamera = async () => {
    setCamState({ status: 'sending' });
    const fd = new FormData();
    Object.entries(cam).forEach(([k, v]) => fd.append(k, String(v)));
    if (srcKind === 'image' && image) fd.append('image', image); else fd.append('videoId', videoId);
    const r = await fetch(`/api/media/camera?lang=${lang}`, { method: 'POST', body: fd });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setCamState({ status: 'failed', error: errText(j.code ?? j.error) }); return; }
    setCamState({ id: j.id, status: 'rendering' }); follow(j.id, setCamState);
  };

  // ── 2. Image → AI video (Kling via Replicate) ──
  const replicate = conns.find((c) => c.provider === 'replicate');
  const [i2vImage, setI2vImage] = useState<File | null>(null);
  const [i2v, setI2v] = useState({ prompt: '', model: 'kwaivgi/kling-v2.1', title: '' });
  const [i2vState, setI2vState] = useState<St>(null);
  const runI2v = async () => {
    if (!i2vImage) return;
    setI2vState({ status: 'sending' });
    const fd = new FormData();
    fd.append('image', i2vImage); fd.append('provider', 'replicate'); fd.append('prompt', i2v.prompt);
    fd.append('model', i2v.model); fd.append('title', i2v.title); fd.append('duration', '5');
    const r = await fetch('/api/ai/video', { method: 'POST', body: fd });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setI2vState({ status: 'failed', error: errText(j.message ?? j.error) }); return; }
    setI2vState({ id: j.id, status: 'rendering' }); follow(j.id, setI2vState);
  };

  const section = 'rounded-3xl border border-[#2A2A45] bg-[#101024] p-5 sm:p-6 mb-8';
  const fx = EFFECTS.find((e) => e.id === cam.effect)!;
  const box = cam.aspect === '16:9' ? 'aspect-video w-full' : cam.aspect === '1:1' ? 'aspect-square w-3/4' : 'aspect-[9/16] w-1/2';
  const status = (s: St) => s && (
    <p className={`text-sm mt-3 ${s.status === 'failed' ? 'text-amber-300' : 'text-slate-300'}`}>{statusText(s.status)} {s.error ?? ''}
      {s.status === 'ready' && <a href={`/${lang}/dashboard/library`} className="ml-2 text-violet-400">{fr ? 'Ouvrir la Bibliothèque →' : 'Open the Library →'}</a>}</p>
  );

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
      <style>{CSS}</style>
      <PageHeader title={fr ? 'Effets caméra' : 'Camera moves'}
        subtitle={fr ? 'Donnez vie à une photo ou à une vidéo avec des mouvements de caméra de cinéma (zoom, travelling, crash zoom, caméra à l’épaule…), calculés par Synthia sans frais. Ou animez une image avec l’IA Kling.'
          : 'Bring a photo or a video to life with cinematic camera moves (zoom, dolly, crash zoom, handheld…), rendered by Synthia at no extra cost. Or animate a picture with the Kling AI.'} />

      <section className={section}>
        <h2 className="text-lg font-bold text-white mb-4">🎥 {fr ? 'Mouvement de caméra' : 'Camera move'}</h2>
        <div className="grid lg:grid-cols-[1fr_320px] gap-6">
          <div className="space-y-5">
            <div className="flex gap-2">
              {(['image', 'video'] as const).map((k) => (
                <button key={k} onClick={() => setSrcKind(k)} className={`px-4 py-2 rounded-xl text-sm ${srcKind === k ? 'bg-violet-600 text-white' : 'bg-white/5 text-slate-300'}`}>
                  {k === 'image' ? (fr ? '🖼️ Une photo' : '🖼️ A photo') : (fr ? '🎞️ Une de mes vidéos' : '🎞️ One of my videos')}
                </button>
              ))}
            </div>
            {srcKind === 'image' ? (
              <label className="block text-xs text-slate-400">{fr ? 'Image JPEG, PNG ou WebP (20 Mo max)' : 'JPEG, PNG or WebP image (20 MB max)'}
                <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => setImage(e.target.files?.[0] ?? null)} className={`${inputCls} mt-1 py-2`} />
              </label>
            ) : videos.length ? (
              <label className="block text-xs text-slate-400">{fr ? 'Vidéo de la Bibliothèque (60 s max utilisées)' : 'Library video (first 60 s used)'}
                <select value={videoId} onChange={(e) => setVideoId(e.target.value)} className={`${inputCls} mt-1 py-2`}>
                  <option value="">{fr ? '— choisir —' : '— pick one —'}</option>
                  {videos.map((v) => <option key={v.id} value={v.id}>{v.title || v.id.slice(0, 8)} {v.duration ? `(${v.duration} s)` : ''}</option>)}
                </select>
              </label>
            ) : <p className="text-sm text-slate-500">{fr ? 'Aucune vidéo prête dans votre Bibliothèque.' : 'No ready video in your Library.'}</p>}

            <div>
              <div className="text-xs text-slate-400 mb-2">{fr ? 'Effet' : 'Effect'}</div>
              <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-2">
                {EFFECTS.map((e) => (
                  <button key={e.id} onClick={() => setCam({ ...cam, effect: e.id })} title={fr ? e.dfr : e.den}
                    className={`text-left rounded-2xl border p-3 transition ${cam.effect === e.id ? 'border-violet-500 bg-violet-500/10' : 'border-[#2A2A45] bg-black/20 hover:border-violet-500/50'}`}>
                    <div className="text-sm text-white">{e.icon} {fr ? e.fr : e.en}</div>
                    <div className="text-[11px] text-slate-500 leading-snug mt-0.5">{fr ? e.dfr : e.den}</div>
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap gap-3 items-end">
              <label className="text-xs text-slate-400">Format
                <select value={cam.aspect} onChange={(e) => setCam({ ...cam, aspect: e.target.value })} className={`${inputCls} mt-1 py-2 w-40`}>
                  <option value="9:16">9:16 (Shorts, TikTok)</option><option value="16:9">16:9 (YouTube)</option><option value="1:1">1:1 (Instagram)</option>
                </select>
              </label>
              {srcKind === 'image' && (
                <label className="text-xs text-slate-400">{fr ? 'Durée (s)' : 'Length (s)'}
                  <input type="number" min={2} max={30} value={cam.duration} onChange={(e) => setCam({ ...cam, duration: Number(e.target.value) })} className={`${inputCls} mt-1 py-2 w-24`} />
                </label>
              )}
              <label className="text-xs text-slate-400">{fr ? 'Intensité' : 'Strength'} ({cam.strength.toFixed(1)}×)
                <input type="range" min={0.5} max={2} step={0.1} value={cam.strength} onChange={(e) => setCam({ ...cam, strength: Number(e.target.value) })} className="mt-3 block w-40 accent-violet-500" />
              </label>
              <label className="text-xs text-slate-400 flex-1 min-w-[160px]">{fr ? 'Titre (facultatif)' : 'Title (optional)'}
                <input value={cam.title} maxLength={255} onChange={(e) => setCam({ ...cam, title: e.target.value })} className={`${inputCls} mt-1 py-2`} />
              </label>
            </div>
            <button disabled={!camReady || camState?.status === 'rendering' || camState?.status === 'sending'} onClick={runCamera} className={btnPrimary}>
              {fr ? 'Créer la vidéo' : 'Create the video'}
            </button>
            {status(camState)}
          </div>

          <div>
            <div className="text-xs text-slate-400 mb-2">{fr ? 'Aperçu du mouvement' : 'Move preview'} — {fx.icon} {fr ? fx.fr : fx.en}</div>
            <div className="rounded-2xl bg-black/40 border border-[#2A2A45] p-4 flex items-center justify-center min-h-[300px]">
              <div className={`${box} overflow-hidden rounded-xl relative`}>
                {srcKind === 'image' && preview
                  ? <img key={cam.effect} src={preview} alt="" className={`cam-prev ${fx.anim} w-full h-full object-cover`} />
                  : srcKind === 'video' && selectedVideo?.thumbFile
                    ? <img key={cam.effect} src={`/api/media/stream/${selectedVideo.thumbFile}`} alt="" className={`cam-prev ${fx.anim} w-full h-full object-cover`} />
                    : <div key={cam.effect} className={`cam-prev ${fx.anim} w-full h-full flex items-center justify-center text-5xl`} style={{ background: PREVIEW_BG }}>🏙️</div>}
              </div>
            </div>
            <p className="text-[11px] text-slate-500 mt-2">{fr ? 'Aperçu indicatif ; le rendu final est en 1080p, 30 images/s, avec un mouvement fluide.' : 'Indicative preview; the final render is 1080p, 30 fps, with a smooth move.'}</p>
          </div>
        </div>
      </section>

      <section className={section}>
        <h2 className="text-lg font-bold text-white mb-1">✨ {fr ? 'Image → vidéo avec l’IA Kling' : 'Image → video with the Kling AI'}</h2>
        <p className="text-sm text-slate-400 mb-4">
          {fr ? 'Kling anime vraiment votre photo (personnages qui bougent, vent, eau…). Utilise votre clé Replicate : Replicate vous facture directement selon ses tarifs.'
            : 'Kling truly animates your photo (moving people, wind, water…). Uses your Replicate key: Replicate bills you directly at its own rates.'}
        </p>
        {replicate ? (
          <div className="space-y-3">
            <div className="grid md:grid-cols-2 gap-3">
              <label className="text-xs text-slate-400">{fr ? 'Image de départ' : 'Starting image'}
                <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => setI2vImage(e.target.files?.[0] ?? null)} className={`${inputCls} mt-1 py-2`} />
              </label>
              <label className="text-xs text-slate-400">{fr ? 'Modèle (Replicate)' : 'Model (Replicate)'}
                <input list="i2v-models" value={i2v.model} onChange={(e) => setI2v({ ...i2v, model: e.target.value })} className={`${inputCls} mt-1 py-2`} />
                <datalist id="i2v-models">{['kwaivgi/kling-v2.1', ...(replicate.videoModels ?? [])].map((m) => <option key={m} value={m} />)}</datalist>
              </label>
            </div>
            <textarea value={i2v.prompt} onChange={(e) => setI2v({ ...i2v, prompt: e.target.value })} rows={3} className={inputCls}
              placeholder={fr ? 'Ex : la femme se retourne et sourit, ses cheveux bougent au vent, lente poussée de caméra' : 'E.g. the woman turns and smiles, hair moving in the wind, slow camera push'} />
            <div className="flex flex-wrap gap-3 items-center">
              <input value={i2v.title} onChange={(e) => setI2v({ ...i2v, title: e.target.value })} maxLength={255} placeholder={fr ? 'Titre (facultatif)' : 'Title (optional)'} className={`${inputCls} py-2 w-64`} />
              <button disabled={!i2vImage || i2v.prompt.trim().length < 5 || i2vState?.status === 'rendering'} onClick={runI2v} className={btnPrimary}>{fr ? 'Animer l’image' : 'Animate the image'}</button>
            </div>
            {status(i2vState)}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm text-slate-500">{fr ? 'Connectez d’abord votre clé Replicate.' : 'Connect your Replicate key first.'}</p>
            <a href={`/${lang}/dashboard/integrations`} className={btnGhost}>{fr ? 'Connexions IA →' : 'AI connections →'}</a>
          </div>
        )}
        <p className="text-[11px] text-slate-500 mt-3">{fr ? 'Astuce : appliquez ensuite un effet caméra à la vidéo obtenue (onglet « Une de mes vidéos » ci-dessus).' : 'Tip: then add a camera move to the result (“One of my videos” above).'}</p>
      </section>
    </div>
  );
}
