'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { PageHeader, btnGhost, btnPrimary, inputCls } from '@/components/dashboard/Shell';
import type { ProjectDto } from '@/components/dashboard/types';

type Lang = 'fr' | 'en';
interface KitPackage { title: string; thumbnail: string; keyword: string; angle: string }
interface Kit {
  lang: string; packages: KitPackage[]; description: string; hashtags: string[]; caption: string;
  thumbs: { h: string; v: string }[]; accent?: string; chosen: number | null; updatedAt: string;
}
interface Engine { id: number; provider: string; label: string | null; isDefault: boolean; textModel: string | null }

const LANGS: [string, string][] = [['fr', 'Français'], ['en', 'English'], ['es', 'Español'], ['pt', 'Português'], ['sw', 'Kiswahili'], ['de', 'Deutsch'], ['it', 'Italiano'], ['ar', 'العربية']];
const ENGINE_NAMES: Record<string, string> = { anthropic: 'Claude', openai: 'ChatGPT', gemini: 'Gemini', mistral: 'Mistral', deepseek: 'DeepSeek', xai: 'Grok', groq: 'Groq', openrouter: 'OpenRouter' };
const COLORS = ['#7C3AED', '#DB2777', '#DC2626', '#EA580C', '#16A34A', '#0891B2', '#2563EB', '#111827'];
const ANGLES: Record<string, [string, string]> = { curiosity: ['Curiosité', 'Curiosity'], benefit: ['Bénéfice', 'Benefit'], bold: ['Audacieux', 'Bold'], contrarian: ['À contre-courant', 'Contrarian'] };

const T = {
  fr: {
    title: 'Miniatures & titres', sub: 'Pour chaque vidéo : 3 couples titre + miniature à tester, une description relue et les hashtags. Plus votre photo de profil et vos bannières de chaîne.',
    tabVideo: '🖼️ Kit d’une vidéo', tabChannel: '👤 Photo de profil & bannières',
    pick: 'Vidéo', pickNone: 'Choisissez une vidéo prête…', subject: 'De quoi parle la vidéo ? (utile si elle n’a pas de script)',
    subjectPh: 'Ex : comment les applis gratuites gagnent de l’argent avec nos données', lang: 'Langue', engine: 'IA qui écrit', color: 'Couleur',
    generate: '✨ Générer le kit', regenerate: '↻ Tout régénérer', generating: 'Création des titres, de la relecture et des miniatures… (30 à 60 s)',
    pack: 'Proposition', yt: 'YouTube 16:9', vert: 'Shorts · TikTok · Reels', small: 'Vue sur téléphone',
    titleLbl: 'Titre', thumbLbl: 'Texte de la miniature (2 à 5 mots)', keyLbl: 'Mot en jaune', redraw: '↻ Redessiner', use: '✓ Utiliser celle-ci', used: '✓ Utilisée',
    desc: 'Description YouTube', tags: 'Hashtags', caption: 'Légende courte (TikTok, Reels, X)', save: 'Enregistrer les textes', saved: 'Enregistré ✓',
    dl: '⬇', applied: 'Titre, hashtags et miniature appliqués à la vidéo. La miniature 16:9 sera envoyée à YouTube à la publication.',
    reviewNote: 'Textes relus automatiquement. Relisez-les quand même avant de publier.',
    empty: 'Aucune vidéo prête. Créez d’abord une vidéo dans le Studio.', subjectRequired: 'Décrivez en une phrase de quoi parle la vidéo.',
    ytNote: 'Pour que YouTube accepte une miniature personnalisée, la chaîne doit être vérifiée par téléphone. Sur les Shorts, YouTube ne l’affiche pas.',
    chName: 'Nom de la chaîne', chTag: 'Slogan (facultatif)', chBg: 'Fond : image d’une vidéo (facultatif)', chBgNone: 'Dégradé de couleur seulement',
    chGo: '🎨 Créer la photo et les bannières', chWorking: 'Création en cours…',
    art: { avatar: 'Photo de profil · 800×800 (tous les réseaux)', youtube: 'Bannière YouTube · 2560×1440', x: 'En-tête X · 1500×500', facebook: 'Couverture Facebook · 1640×624' },
    artNote: 'Le texte reste dans la zone visible sur téléphone, ordinateur et télé. TikTok et Instagram n’ont pas de bannière : utilisez la photo de profil.',
  },
  en: {
    title: 'Thumbnails & titles', sub: 'For each video: 3 title + thumbnail pairs to test, a proofread description and hashtags. Plus your profile picture and channel banners.',
    tabVideo: '🖼️ Video kit', tabChannel: '👤 Profile picture & banners',
    pick: 'Video', pickNone: 'Pick a ready video…', subject: 'What is the video about? (useful if it has no script)',
    subjectPh: 'E.g. how free apps make money from our data', lang: 'Language', engine: 'AI writer', color: 'Colour',
    generate: '✨ Generate the kit', regenerate: '↻ Regenerate all', generating: 'Writing titles, proofreading and drawing thumbnails… (30–60 s)',
    pack: 'Option', yt: 'YouTube 16:9', vert: 'Shorts · TikTok · Reels', small: 'Phone view',
    titleLbl: 'Title', thumbLbl: 'Thumbnail text (2–5 words)', keyLbl: 'Yellow word', redraw: '↻ Redraw', use: '✓ Use this one', used: '✓ In use',
    desc: 'YouTube description', tags: 'Hashtags', caption: 'Short caption (TikTok, Reels, X)', save: 'Save texts', saved: 'Saved ✓',
    dl: '⬇', applied: 'Title, hashtags and thumbnail applied to the video. The 16:9 thumbnail will be sent to YouTube when publishing.',
    reviewNote: 'Texts were proofread automatically. Still read them before publishing.',
    empty: 'No ready video yet. Create one in the Studio first.', subjectRequired: 'Describe in one sentence what the video is about.',
    ytNote: 'YouTube accepts custom thumbnails only on phone-verified channels. Shorts do not display them.',
    chName: 'Channel name', chTag: 'Tagline (optional)', chBg: 'Background: a frame of a video (optional)', chBgNone: 'Colour gradient only',
    chGo: '🎨 Create picture and banners', chWorking: 'Creating…',
    art: { avatar: 'Profile picture · 800×800 (every network)', youtube: 'YouTube banner · 2560×1440', x: 'X header · 1500×500', facebook: 'Facebook cover · 1640×624' },
    artNote: 'Text stays inside the area visible on phones, computers and TVs. TikTok and Instagram have no banner: use the profile picture.',
  },
};

const img = (f: string, v: string) => `/api/media/stream/${f}?v=${encodeURIComponent(v)}`;

function EngineSelect({ value, onChange, engines, lang }: { value: string; onChange: (v: string) => void; engines: Engine[]; lang: Lang }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={`${inputCls} mt-1 py-2`}>
      <option value="synthia">Synthia (inclus)</option>
      {engines.map((c) => {
        const several = engines.filter((x) => x.provider === c.provider).length > 1;
        const v = c.provider === 'custom' || (several && !c.isDefault) ? `${c.provider}:${c.id}` : c.provider;
        const name = c.provider === 'custom' ? (c.label ?? 'API') : `${ENGINE_NAMES[c.provider] ?? c.provider}${several ? ` (${c.label || (c.isDefault ? (lang === 'fr' ? 'par défaut' : 'default') : `#${c.id}`)})` : ''}`;
        return <option key={c.id} value={v}>{name} · {c.textModel}</option>;
      })}
    </select>
  );
}

function VideoKit({ lang, projects, engines }: { lang: Lang; projects: ProjectDto[]; engines: Engine[] }) {
  const t = T[lang];
  const [pid, setPid] = useState('');
  const [kit, setKit] = useState<Kit | null>(null);
  const [subject, setSubject] = useState('');
  const [outLang, setOutLang] = useState<string>(lang);
  const [engine, setEngine] = useState('synthia');
  const [accent, setAccent] = useState(COLORS[0]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [tagsText, setTagsText] = useState('');

  const project = projects.find((p) => p.id === pid) ?? null;

  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get('project');
    if (q && projects.some((p) => p.id === q)) setPid(q);
  }, [projects]);

  useEffect(() => {
    setKit(null); setError(''); setInfo('');
    if (!pid) return;
    fetch(`/api/projects/${pid}/kit`).then((r) => (r.ok ? r.json() : null)).then((j) => {
      if (j?.kit) { setKit(j.kit); setTagsText(j.kit.hashtags.join(' ')); if (j.kit.accent) setAccent(j.kit.accent); }
    }).catch(() => {});
  }, [pid]);

  const generate = async () => {
    if (!project) return;
    setBusy('gen'); setError(''); setInfo('');
    try {
      const r = await fetch(`/api/projects/${project.id}/kit`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lang: outLang, engine, subject, accent }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error === 'subject_required' ? t.subjectRequired : (j.error ?? 'Error'));
      setKit(j.kit); setTagsText(j.kit.hashtags.join(' ')); setInfo(t.reviewNote);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(''); }
  };

  const patch = async (body: Record<string, unknown>, what: string) => {
    if (!project || !kit) return;
    setBusy(what); setError('');
    try {
      const r = await fetch(`/api/projects/${project.id}/kit`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ packages: kit.packages, description: kit.description, caption: kit.caption,
          hashtags: tagsText.split(/[\s,]+/).filter(Boolean), accent, ...body }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? 'Error');
      setKit(j.kit); setTagsText(j.kit.hashtags.join(' '));
      setInfo(typeof body.apply === 'number' ? t.applied : what === 'save' ? t.saved : '');
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(''); }
  };

  const setPkg = (i: number, k: keyof KitPackage, v: string) =>
    setKit((cur) => (cur ? { ...cur, packages: cur.packages.map((p, j) => (j === i ? { ...p, [k]: v } : p)) } : cur));

  if (!projects.length) return <div className="glow-card rounded-3xl p-10 text-center text-slate-400">{t.empty}</div>;

  return (
    <div>
      <div className="glow-card rounded-3xl p-5 sm:p-6 mb-6">
        <div className="grid sm:grid-cols-2 gap-4">
          <label className="text-xs text-slate-400 sm:col-span-2">{t.pick}
            <select value={pid} onChange={(e) => setPid(e.target.value)} className={`${inputCls} mt-1 py-2`}>
              <option value="">{t.pickNone}</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.title || p.id} · {new Date(p.createdAt).toLocaleDateString(lang)}</option>)}
            </select>
          </label>
          {project && !project.script && (
            <label className="text-xs text-slate-400 sm:col-span-2">{t.subject}
              <input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder={t.subjectPh} className={`${inputCls} mt-1`} spellCheck lang={outLang} />
            </label>
          )}
          <label className="text-xs text-slate-400">{t.lang}
            <select value={outLang} onChange={(e) => setOutLang(e.target.value)} className={`${inputCls} mt-1 py-2`}>
              {LANGS.map(([id, l]) => <option key={id} value={id}>{l}</option>)}
            </select>
          </label>
          <label className="text-xs text-slate-400">{t.engine}<EngineSelect value={engine} onChange={setEngine} engines={engines} lang={lang} /></label>
          <div className="text-xs text-slate-400 sm:col-span-2">{t.color}
            <div className="flex gap-2 mt-1">
              {COLORS.map((c) => (
                <button key={c} type="button" onClick={() => setAccent(c)} aria-label={c}
                  className={`w-8 h-8 rounded-full border-2 ${accent === c ? 'border-white scale-110' : 'border-transparent'}`} style={{ background: c }} />
              ))}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3 mt-5">
          <button onClick={generate} disabled={!project || Boolean(busy)} className={btnPrimary}>{kit ? t.regenerate : t.generate}</button>
          {busy === 'gen' && <span className="text-xs text-violet-300 animate-pulse">{t.generating}</span>}
        </div>
        {error && <p className="text-sm text-red-400 mt-3">{error}</p>}
        {info && <p className="text-sm text-green-400 mt-3">{info}</p>}
      </div>

      {kit && project && (
        <>
          <div className="grid lg:grid-cols-3 gap-4 mb-6">
            {kit.packages.map((p, i) => {
              const th = kit.thumbs[i];
              const chosen = kit.chosen === i;
              return (
                <div key={i} className={`rounded-3xl border p-4 bg-[#13132A] ${chosen ? 'border-green-500' : 'border-[#2A2A45]'}`}>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-semibold text-white">{t.pack} {String.fromCharCode(65 + i)}</span>
                    {p.angle && <span className="text-[10px] px-2 py-0.5 rounded-full bg-violet-500/20 text-violet-200">{(Object.entries(ANGLES).find(([k]) => p.angle.toLowerCase().includes(k))?.[1] ?? [p.angle, p.angle])[lang === 'fr' ? 0 : 1]}</span>}
                  </div>
                  {th && (
                    <div className="space-y-2">
                      <div className="relative">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={img(th.h, kit.updatedAt)} alt="" className="w-full rounded-xl aspect-video object-cover" />
                        <a href={`/api/media/stream/${th.h}?download=1`} className="absolute top-2 right-2 text-xs px-2 py-1 rounded bg-black/70 text-white" title={t.yt}>{t.dl}</a>
                        <span className="absolute bottom-2 left-2 text-[10px] px-1.5 py-0.5 rounded bg-black/70 text-white">{t.yt}</span>
                      </div>
                      <div className="flex gap-2 items-end">
                        <div className="relative w-1/3">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={img(th.v, kit.updatedAt)} alt="" className="w-full rounded-xl aspect-[9/16] object-cover" />
                          <a href={`/api/media/stream/${th.v}?download=1`} className="absolute top-1 right-1 text-[10px] px-1.5 py-0.5 rounded bg-black/70 text-white" title={t.vert}>{t.dl}</a>
                        </div>
                        <div className="flex-1 text-[10px] text-slate-500">
                          {t.vert}
                          <div className="mt-2">{t.small}</div>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={img(th.h, kit.updatedAt)} alt="" style={{ width: 168 }} className="rounded mt-1 max-w-full" />
                        </div>
                      </div>
                    </div>
                  )}
                  <label className="block text-[11px] text-slate-400 mt-3">{t.titleLbl}
                    <span className={`float-right ${p.title.length > 70 ? 'text-red-400' : 'text-slate-500'}`}>{p.title.length}/70</span>
                    <textarea value={p.title} maxLength={100} rows={2} onChange={(e) => setPkg(i, 'title', e.target.value)} className={`${inputCls} mt-1 py-2 resize-none`} spellCheck lang={kit.lang} />
                  </label>
                  <label className="block text-[11px] text-slate-400 mt-2">{t.thumbLbl}
                    <input value={p.thumbnail} maxLength={40} onChange={(e) => setPkg(i, 'thumbnail', e.target.value)} className={`${inputCls} mt-1 py-2`} spellCheck lang={kit.lang} />
                  </label>
                  <label className="block text-[11px] text-slate-400 mt-2">{t.keyLbl}
                    <input value={p.keyword} maxLength={40} onChange={(e) => setPkg(i, 'keyword', e.target.value)} className={`${inputCls} mt-1 py-2`} />
                  </label>
                  <div className="flex gap-2 mt-3">
                    <button onClick={() => patch({ rerender: i }, `redraw${i}`)} disabled={Boolean(busy)} className={btnGhost}>{busy === `redraw${i}` ? '…' : t.redraw}</button>
                    <button onClick={() => patch({ apply: i }, `apply${i}`)} disabled={Boolean(busy) || p.title.length > 70}
                      className={`${btnGhost} ml-auto ${chosen ? 'border-green-500 text-green-300' : ''}`}>{busy === `apply${i}` ? '…' : chosen ? t.used : t.use}</button>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="glow-card rounded-3xl p-5 sm:p-6 grid gap-4">
            <label className="text-xs text-slate-400">{t.desc}
              <textarea value={kit.description} rows={8} onChange={(e) => setKit({ ...kit, description: e.target.value })} className={`${inputCls} mt-1 resize-y`} spellCheck lang={kit.lang} />
            </label>
            <label className="text-xs text-slate-400">{t.tags}
              <input value={tagsText} onChange={(e) => setTagsText(e.target.value)} className={`${inputCls} mt-1`} />
            </label>
            <label className="text-xs text-slate-400">{t.caption}
              <span className={`float-right ${kit.caption.length > 150 ? 'text-amber-400' : 'text-slate-500'}`}>{kit.caption.length}/150</span>
              <textarea value={kit.caption} rows={2} onChange={(e) => setKit({ ...kit, caption: e.target.value })} className={`${inputCls} mt-1 resize-none`} spellCheck lang={kit.lang} />
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <button onClick={() => patch({}, 'save')} disabled={Boolean(busy)} className={btnPrimary}>{busy === 'save' ? '…' : t.save}</button>
              <span className="text-[11px] text-slate-500">{t.ytNote}</span>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function ChannelArt({ lang, projects }: { lang: Lang; projects: ProjectDto[] }) {
  const t = T[lang];
  const [name, setName] = useState('');
  const [tagline, setTagline] = useState('');
  const [accent, setAccent] = useState(COLORS[0]);
  const [pid, setPid] = useState('');
  const [files, setFiles] = useState<string[]>([]);
  const [version, setVersion] = useState(String(Date.now()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    fetch('/api/brand/art').then((r) => (r.ok ? r.json() : null)).then((j) => {
      if (!j) return;
      setFiles(j.files ?? []);
      if (j.settings) { setName(j.settings.name ?? ''); setTagline(j.settings.tagline ?? ''); setAccent(j.settings.accent ?? COLORS[0]); setPid(j.settings.projectId ?? ''); }
    }).catch(() => {});
  }, []);

  const go = async () => {
    setBusy(true); setError('');
    try {
      const r = await fetch('/api/brand/art', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, tagline, accent, projectId: pid || null }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error ?? 'Error');
      setFiles(j.files); setVersion(String(j.version));
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  return (
    <div>
      <div className="glow-card rounded-3xl p-5 sm:p-6 mb-6 grid sm:grid-cols-2 gap-4">
        <label className="text-xs text-slate-400">{t.chName}
          <input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} className={`${inputCls} mt-1`} spellCheck />
        </label>
        <label className="text-xs text-slate-400">{t.chTag}
          <input value={tagline} maxLength={70} onChange={(e) => setTagline(e.target.value)} className={`${inputCls} mt-1`} spellCheck />
        </label>
        <label className="text-xs text-slate-400">{t.chBg}
          <select value={pid} onChange={(e) => setPid(e.target.value)} className={`${inputCls} mt-1 py-2`}>
            <option value="">{t.chBgNone}</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.title || p.id}</option>)}
          </select>
        </label>
        <div className="text-xs text-slate-400">{t.color}
          <div className="flex gap-2 mt-1">
            {COLORS.map((c) => (
              <button key={c} type="button" onClick={() => setAccent(c)} aria-label={c}
                className={`w-8 h-8 rounded-full border-2 ${accent === c ? 'border-white scale-110' : 'border-transparent'}`} style={{ background: c }} />
            ))}
          </div>
        </div>
        <div className="sm:col-span-2 flex flex-wrap items-center gap-3">
          <button onClick={go} disabled={busy || !name.trim()} className={btnPrimary}>{busy ? t.chWorking : t.chGo}</button>
          <span className="text-[11px] text-slate-500">{t.artNote}</span>
        </div>
        {error && <p className="text-sm text-red-400 sm:col-span-2">{error}</p>}
      </div>

      {files.length > 0 && (
        <div className="grid md:grid-cols-2 gap-4">
          {(['avatar', 'youtube', 'x', 'facebook'] as const).filter((k) => files.includes(k)).map((k) => (
            <div key={k} className="rounded-3xl border border-[#2A2A45] bg-[#13132A] p-4">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs text-white">{t.art[k]}</span>
                <a href={`/api/brand/art?kind=${k}&download=1`} className={btnGhost}>⬇</a>
              </div>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={`/api/brand/art?kind=${k}&v=${version}`} alt="" className={k === 'avatar' ? 'w-40 h-40 rounded-full mx-auto' : 'w-full rounded-xl'} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function KitPage() {
  const params = useParams();
  const lang: Lang = params?.lang === 'en' ? 'en' : 'fr';
  const t = T[lang];
  const [tab, setTab] = useState<'video' | 'channel'>('video');
  const [projects, setProjects] = useState<ProjectDto[] | null>(null);
  const [engines, setEngines] = useState<Engine[]>([]);

  const load = useCallback(() => {
    fetch('/api/projects').then((r) => r.json())
      .then((j) => setProjects((j.projects ?? []).filter((p: ProjectDto) => p.status === 'ready' && p.outputFile)))
      .catch(() => setProjects([]));
  }, []);
  useEffect(() => {
    load();
    if (new URLSearchParams(window.location.search).get('tab') === 'channel') setTab('channel');
    fetch('/api/integrations').then((r) => (r.ok ? r.json() : null))
      .then((j) => setEngines((j?.connections ?? []).filter((c: Engine) => c.textModel))).catch(() => {});
  }, [load]);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
      <PageHeader title={t.title} subtitle={t.sub} />
      <div className="flex gap-2 mb-6">
        {(['video', 'channel'] as const).map((k) => (
          <button key={k} onClick={() => setTab(k)}
            className={`px-4 py-2 rounded-xl text-sm font-medium transition-all ${tab === k ? 'bg-violet-600 text-white' : 'bg-white/5 text-slate-400 hover:text-white'}`}>
            {k === 'video' ? t.tabVideo : t.tabChannel}
          </button>
        ))}
      </div>
      {projects === null ? <div className="h-40 rounded-3xl bg-white/5 animate-pulse" />
        : tab === 'video' ? <VideoKit lang={lang} projects={projects} engines={engines} /> : <ChannelArt lang={lang} projects={projects} />}
    </div>
  );
}
