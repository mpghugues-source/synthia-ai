'use client';

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { PageHeader, inputCls, btnPrimary, btnGhost } from '@/components/dashboard/Shell';

type Lang = 'fr' | 'en';
type Json = Record<string, unknown>;
interface Call { id: string; name: string; args: Json }
type Item =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool'; id: string; name: string; state: 'running' | 'ok' | 'error' | 'waiting'; result?: unknown; args?: Json };
interface Pending { id: string; name: string; title: string; args: Json }
interface Engine { id: number; provider: string; label: string | null; isDefault: boolean; textModel: string | null }

const ENGINE_NAMES: Record<string, string> = {
  anthropic: 'Claude', openai: 'ChatGPT', gemini: 'Gemini', mistral: 'Mistral', deepseek: 'DeepSeek', xai: 'Grok', groq: 'Groq', openrouter: 'OpenRouter',
};

const TOOL_NAMES: Record<string, [string, string, string]> = {
  get_connections: ['🔗', 'Vérifie vos comptes et vos IA', 'Checking your accounts and AIs'],
  list_videos: ['🎞️', 'Consulte votre bibliothèque', 'Looking at your library'],
  get_video: ['🔎', 'Vérifie une vidéo', 'Checking a video'],
  import_video_from_url: ['📥', 'Importer une vidéo depuis un lien', 'Import a video from a link'],
  generate_ai_video: ['🤖', 'Générer une vidéo IA (facturée sur votre clé)', 'Generate an AI video (billed on your key)'],
  add_camera_effect: ['🎥', 'Créer une vidéo avec un effet caméra', 'Make a video with a camera move'],
  write_copy: ['🚀', 'Écrit des textes viraux', 'Writing viral copy'],
  write_script: ['✍️', 'Écrit un script', 'Writing a script'],
  create_narrated_video: ['🎙️', 'Créer une vidéo narrée (compte dans le quota)', 'Make a narrated video (counts in the quota)'],
  make_publishing_kit: ['🖼️', 'Crée miniatures, titres et description', 'Making thumbnails, titles and description'],
  publish_video: ['📤', 'Publier ou programmer la vidéo', 'Publish or schedule the video'],
};

const SUGGESTIONS: [string, string][] = [
  ['Fais-moi une vidéo verticale de 45 s sur 3 astuces pour épargner avec un petit salaire', 'Make me a 45-second vertical video with 3 tips to save on a small salary'],
  ['Quelles sont mes dernières vidéos et où en sont-elles ?', 'What are my latest videos and where are they at?'],
  ['Prépare miniatures, titres et description pour ma dernière vidéo prête', 'Prepare thumbnails, titles and a description for my latest ready video'],
  ['Donne-moi un plan de 14 jours de vidéos pour une boutique de mode à Kinshasa', 'Give me a 14-day video plan for a fashion shop in Kinshasa'],
];

// ── Tiny safe Markdown (bold, inline code, links, lists): React elements only, never HTML strings ──

function inline(text: string, key: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|\*[^*\s][^*]*\*|_[^_\s][^_]*_(?![\w])|`[^`]+`|\[[^\]]+\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
  let last = 0; let m: RegExpExecArray | null; let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    const k = `${key}-${i++}`;
    if (t.startsWith('**')) out.push(<strong key={k} className="text-white">{t.slice(2, -2)}</strong>);
    else if (t.startsWith('*') || t.startsWith('_')) out.push(<em key={k}>{t.slice(1, -1)}</em>);
    else if (t.startsWith('`')) out.push(<code key={k} className="px-1 rounded bg-white/10 text-violet-200 text-[0.85em]">{t.slice(1, -1)}</code>);
    else if (t.startsWith('[')) {
      const label = t.slice(1, t.indexOf(']('));
      out.push(<a key={k} href={m[2]} target="_blank" rel="noopener noreferrer" className="text-violet-300 underline">{label}</a>);
    } else out.push(<a key={k} href={t} target="_blank" rel="noopener noreferrer" className="text-violet-300 underline break-all">{t}</a>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r/g, '').split('\n');
  const blocks: React.ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flush = () => {
    if (!list) return;
    const L = list.ordered ? 'ol' : 'ul';
    blocks.push(<L key={`l${blocks.length}`} className={`${list.ordered ? 'list-decimal' : 'list-disc'} pl-5 space-y-1 my-1`}>
      {list.items.map((it, i) => <li key={i}>{inline(it, `li${blocks.length}-${i}`)}</li>)}</L>);
    list = null;
  };
  let table: string[][] | null = null;
  const flushTable = () => {
    if (!table) return;
    const rows = table.filter((r) => !r.every((c) => /^:?-{2,}:?$/.test(c.trim())));
    const [head, ...body] = rows;
    const k = blocks.length;
    blocks.push(
      <div key={`t${k}`} className="overflow-x-auto my-2">
        <table className="text-xs border-collapse min-w-full">
          {head && <thead><tr>{head.map((c, j) => <th key={j} className="text-left font-semibold text-white border-b border-[#2A2A45] px-2 py-1.5">{inline(c.trim(), `th${k}-${j}`)}</th>)}</tr></thead>}
          <tbody>{body.map((r, i) => <tr key={i} className="border-b border-white/5">{r.map((c, j) => <td key={j} className="px-2 py-1.5 align-top">{inline(c.trim(), `td${k}-${i}-${j}`)}</td>)}</tr>)}</tbody>
        </table>
      </div>);
    table = null;
  };
  lines.forEach((line, i) => {
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flush();
      (table ??= []).push(line.trim().slice(1, -1).split('|'));
      return;
    }
    flushTable();
    const b =/^\s*[-*•]\s+(.*)$/.exec(line); const o = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (b || o) {
      const ordered = Boolean(o);
      if (list && list.ordered !== ordered) flush();
      if (!list) list = { ordered, items: [] };
      list.items.push((b ?? o)![1]);
      return;
    }
    flush();
    const h = /^#{1,4}\s+(.*)$/.exec(line);
    const q = /^\s*>\s?(.*)$/.exec(line);
    if (h) blocks.push(<p key={i} className="font-semibold text-white mt-2">{inline(h[1], `h${i}`)}</p>);
    else if (q) blocks.push(<p key={i} className="border-l-2 border-violet-500/60 pl-3 text-slate-400">{inline(q[1], `q${i}`)}</p>);
    else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) blocks.push(<hr key={i} className="border-[#2A2A45] my-2" />);
    else if (line.trim()) blocks.push(<p key={i}>{inline(line, `p${i}`)}</p>);
    else blocks.push(<div key={i} className="h-2" />);
  });
  flush();
  flushTable();
  return <div className="space-y-1 leading-relaxed">{blocks}</div>;
}

// ── Result cards ──

function VideoStatus({ id, lang }: { id: string; lang: Lang }) {
  const [p, setP] = useState<{ status: string; title: string | null; error?: string | null } | null>(null);
  useEffect(() => {
    let alive = true; let t: ReturnType<typeof setTimeout>;
    const load = () => fetch(`/api/projects/${encodeURIComponent(id)}`).then((r) => (r.ok ? r.json() : null)).then((j) => {
      if (!alive || !j?.project) return;
      setP(j.project);
      if (j.project.status === 'rendering') t = setTimeout(load, 10_000);
    }).catch(() => { if (alive) t = setTimeout(load, 20_000); });
    load();
    return () => { alive = false; clearTimeout(t); };
  }, [id]);
  const st = p?.status ?? 'rendering';
  return (
    <div className="mt-2 flex flex-wrap items-center gap-3 rounded-xl border border-[#2A2A45] bg-[#101024] px-3 py-2 text-xs">
      <span>{st === 'ready' ? '✅' : st === 'failed' ? '⚠️' : <span className="inline-block w-3 h-3 rounded-full border-2 border-violet-400 border-t-transparent animate-spin align-middle" />}</span>
      <span className="text-slate-200 font-medium truncate max-w-[16rem]">{p?.title || id}</span>
      <span className="text-slate-400">{st === 'ready' ? (lang === 'fr' ? 'prête — à regarder et approuver' : 'ready — watch and approve it')
        : st === 'failed' ? (p?.error || (lang === 'fr' ? 'échec' : 'failed')) : (lang === 'fr' ? 'en préparation…' : 'rendering…')}</span>
      <a href={`/${lang}/dashboard/library`} className="ml-auto text-violet-300 hover:text-violet-200">{lang === 'fr' ? 'Bibliothèque →' : 'Library →'}</a>
    </div>
  );
}

function ToolCard({ it, lang }: { it: Extract<Item, { kind: 'tool' }>; lang: Lang }) {
  const [open, setOpen] = useState(false);
  const [icon, fr, en] = TOOL_NAMES[it.name] ?? ['⚙️', it.name, it.name];
  const r = it.result as Json | undefined;
  const videoId = it.state === 'ok' && r && typeof r.id === 'string' && r.status === 'rendering' ? r.id : null;
  const kitUrl = it.state === 'ok' && r && typeof r.reviewAt === 'string' ? r.reviewAt.replace(/^https?:\/\/[^/]+/, '').replace(/^\/fr\//, `/${lang}/`) : null;
  return (
    <div className="my-1.5">
      <button onClick={() => setOpen(!open)} className="flex items-center gap-2 text-xs text-slate-400 hover:text-slate-200">
        <span>{icon}</span>
        <span>{lang === 'fr' ? fr : en}</span>
        {it.state === 'running' && <span className="inline-block w-3 h-3 rounded-full border-2 border-violet-400 border-t-transparent animate-spin" />}
        {it.state === 'ok' && <span className="text-emerald-400">✓</span>}
        {it.state === 'error' && <span className="text-amber-400">⚠</span>}
        {it.state === 'waiting' && <span className="text-amber-300">{lang === 'fr' ? '· en attente de votre accord' : '· waiting for your OK'}</span>}
        <span className="text-slate-600">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <pre className="mt-1 max-h-64 overflow-auto rounded-lg bg-black/40 p-2 text-[11px] text-slate-400 whitespace-pre-wrap break-words">
          {JSON.stringify(it.result ?? it.args ?? {}, null, 1)}
        </pre>
      )}
      {it.state === 'error' && typeof it.result === 'string' && <p className="text-[11px] text-amber-300/80 mt-0.5">{it.result.replace(/^[a-z_]+: /, '')}</p>}
      {videoId && <VideoStatus id={videoId} lang={lang} />}
      {kitUrl && <a href={kitUrl} className="inline-block mt-1 text-xs text-violet-300 hover:text-violet-200">{lang === 'fr' ? '🖼️ Voir les miniatures et choisir →' : '🖼️ See the thumbnails and pick one →'}</a>}
    </div>
  );
}

function ArgsSummary({ args }: { args: Json }) {
  const rows = Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== '');
  return (
    <dl className="mt-2 space-y-1 text-xs">
      {rows.map(([k, v]) => (
        <div key={k} className="flex gap-2">
          <dt className="text-slate-500 shrink-0 w-24">{k}</dt>
          <dd className="text-slate-200 whitespace-pre-wrap break-words max-h-40 overflow-auto">{typeof v === 'string' ? v : JSON.stringify(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

const ERRORS: Record<string, [string, string]> = {
  not_connected: ['Cette IA n’est pas connectée : ajoutez sa clé dans Connexions IA.', 'This AI is not connected: add its key in AI connections.'],
  ai_not_configured: ['L’IA de Synthia n’est pas configurée sur le serveur.', 'Synthia’s AI is not configured on the server.'],
  invalid_key: ['La clé de cette IA a été refusée : vérifiez-la dans Connexions IA.', 'This AI refused the key: check it in AI connections.'],
  rate_limited: ['Trop de demandes ou crédit épuisé chez ce fournisseur. Réessayez dans un moment ou choisissez une autre IA.', 'Too many requests or no credit left with this provider. Retry later or pick another AI.'],
  busy: ['L’assistant travaille déjà sur cette conversation.', 'The assistant is already working on this conversation.'],
};
const errText = (code: string, lang: Lang) => (ERRORS[code] ? ERRORS[code][lang === 'fr' ? 0 : 1]
  : lang === 'fr' ? 'L’IA n’a pas pu répondre. Réessayez.' : 'The AI could not answer. Please retry.');

export default function AssistantPage() {
  const params = useParams();
  const lang: Lang = params?.lang === 'en' ? 'en' : 'fr';
  const [convId, setConvId] = useState<string | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [engine, setEngine] = useState('synthia');
  const [engines, setEngines] = useState<Engine[]>([]);
  const endRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    fetch('/api/integrations').then((r) => (r.ok ? r.json() : null))
      .then((j) => setEngines((j?.connections ?? []).filter((c: Engine) => c.textModel))).catch(() => {});
  }, []);

  const load = useCallback((id: string) => {
    fetch(`/api/assistant/${id}`).then((r) => (r.ok ? r.json() : null)).then((j) => {
      const c = j?.conversation;
      if (!c) { setConvId(null); return; }
      setConvId(c.id); setEngine(c.engine ?? 'synthia');
      const list: Item[] = [];
      const results = new Map<string, { ok: boolean; result: unknown }>();
      for (const m of c.messages) if (m.role === 'tool') results.set(m.callId, { ok: m.ok, result: m.result });
      const waiting = new Set((c.pending ?? []).map((p: Pending) => p.id));
      for (const m of c.messages) {
        if (m.role === 'user') list.push({ kind: 'user', text: m.content });
        else if (m.role === 'assistant') {
          if (m.content) list.push({ kind: 'assistant', text: m.content });
          for (const call of (m.calls ?? []) as Call[]) {
            const r = results.get(call.id);
            list.push({ kind: 'tool', id: call.id, name: call.name, args: call.args,
              state: r ? (r.ok ? 'ok' : 'error') : waiting.has(call.id) ? 'waiting' : 'error', result: r?.result });
          }
        }
      }
      setItems(list); setPending(c.pending ?? []);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('c');
    if (id) load(id);
  }, [load]);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [items, pending, busy]);

  const newChat = () => {
    setConvId(null); setItems([]); setPending([]); setError('');
    window.history.replaceState(null, '', `/${lang}/dashboard/assistant`);
    boxRef.current?.focus();
  };

  const send = async (payload: { message?: string; decisions?: Record<string, 'allow' | 'deny'> }) => {
    if (busy) return;
    setBusy(true); setError('');
    if (payload.message) setItems((x) => [...x, { kind: 'user', text: payload.message! }]);
    if (payload.decisions) {
      const d = payload.decisions;
      setItems((x) => x.map((it) => (it.kind === 'tool' && it.state === 'waiting'
        ? { ...it, state: d[it.id] === 'allow' && !payload.message ? 'running' : 'error', result: d[it.id] === 'allow' && !payload.message ? it.result : (lang === 'fr' ? 'refusé' : 'refused') } : it)));
    } else if (payload.message && pending.length) {
      setItems((x) => x.map((it) => (it.kind === 'tool' && it.state === 'waiting' ? { ...it, state: 'error', result: lang === 'fr' ? 'refusé' : 'refused' } : it)));
    }
    setPending([]);
    let currentId = convId;
    try {
      const res = await fetch('/api/assistant', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: convId, engine, lang, ...payload }),
      });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}));
        setError(errText(j.error ?? '', lang));
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let cut;
        while ((cut = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, cut); buf = buf.slice(cut + 2);
          const line = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          let e: Json;
          try { e = JSON.parse(line.slice(6)); } catch { continue; }
          if (e.type === 'conversation') {
            currentId = String(e.id);
            if (!convId) {
              setConvId(currentId);
              window.history.replaceState(null, '', `/${lang}/dashboard/assistant?c=${currentId}`);
              window.dispatchEvent(new Event('synthia:drafts'));
            }
          } else if (e.type === 'assistant') {
            const calls = (e.calls as Call[]) ?? [];
            setItems((x) => [...x, ...(e.text ? [{ kind: 'assistant', text: String(e.text) } as Item] : []),
              ...calls.map((c) => ({ kind: 'tool', id: c.id, name: c.name, args: c.args, state: 'running' } as Item))]);
          } else if (e.type === 'tool_start') {
            setItems((x) => (x.some((it) => it.kind === 'tool' && it.id === e.id) ? x.map((it) => (it.kind === 'tool' && it.id === e.id ? { ...it, state: 'running' } : it))
              : [...x, { kind: 'tool', id: String(e.id), name: String(e.name), state: 'running' }]));
          } else if (e.type === 'tool_result') {
            setItems((x) => x.map((it) => (it.kind === 'tool' && it.id === e.id ? { ...it, state: e.ok ? 'ok' : 'error', result: e.result } : it)));
          } else if (e.type === 'confirm') {
            const calls = e.calls as Pending[];
            const ids = new Set(calls.map((c) => c.id));
            setItems((x) => x.map((it) => (it.kind === 'tool' && ids.has(it.id) ? { ...it, state: 'waiting' } : it)));
            setPending(calls);
          } else if (e.type === 'error') {
            setError(errText(String(e.error), lang));
          }
        }
      }
    } catch {
      // connection cut: the server finishes the turn and saves it; reload it
      if (currentId) setTimeout(() => load(currentId!), 3000);
    } finally {
      setBusy(false);
      setItems((x) => x.map((it) => (it.kind === 'tool' && it.state === 'running' ? { ...it, state: 'error', result: it.result ?? '…' } : it)));
      setTimeout(() => boxRef.current?.focus(), 50);
    }
  };

  const submit = () => {
    const m = input.trim();
    if (!m || busy) return;
    setInput('');
    send({ message: m });
  };
  const decideAll = (v: 'allow' | 'deny') => send({ decisions: Object.fromEntries(pending.map((p) => [p.id, v])) });

  const engineOptions = engines.map((c) => {
    const several = engines.filter((x) => x.provider === c.provider).length > 1;
    const value = c.provider === 'custom' || (several && !c.isDefault) ? `${c.provider}:${c.id}` : c.provider;
    const name = c.provider === 'custom' ? (c.label ?? 'API') : `${ENGINE_NAMES[c.provider] ?? c.provider}${several ? ` (${c.label || (c.isDefault ? (lang === 'fr' ? 'par défaut' : 'default') : `#${c.id}`)})` : ''}`;
    return { value, label: `${name} · ${c.textModel}` };
  });
  if (engine !== 'synthia' && !engineOptions.some((o) => o.value === engine)) engineOptions.push({ value: engine, label: engine });

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 sm:py-8 flex flex-col min-h-[calc(100vh-4rem)]">
      <PageHeader
        title={lang === 'fr' ? 'Assistant IA' : 'AI assistant'}
        subtitle={lang === 'fr'
          ? 'Dites ce que vous voulez : l’assistant écrit, crée vos vidéos, prépare miniatures et textes. Il vous demande votre accord avant toute action qui consomme votre quota, votre crédit ou qui publie.'
          : 'Say what you want: the assistant writes, makes your videos, prepares thumbnails and copy. It asks for your OK before anything that uses your quota, your credit or posts.'}
        action={
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-xs text-slate-400">
              {lang === 'fr' ? 'IA' : 'AI'}
              <select value={engine} onChange={(e) => setEngine(e.target.value)} disabled={busy} className={`${inputCls} mt-1 py-2 w-48 sm:w-56`}>
                <option value="synthia">Synthia (inclus)</option>
                {engineOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </label>
            <button onClick={newChat} className={`${btnGhost} py-2.5`}>＋ {lang === 'fr' ? 'Nouvelle conversation' : 'New chat'}</button>
          </div>
        }
      />

      <div className="flex-1 glow-card rounded-3xl p-4 sm:p-6 mb-4 overflow-hidden">
        {!items.length && !busy ? (
          <div className="py-8 text-center">
            <div className="text-4xl mb-3">💬</div>
            <p className="text-slate-300 font-medium">{lang === 'fr' ? 'Que voulez-vous créer aujourd’hui ?' : 'What do you want to make today?'}</p>
            <div className="mt-5 grid sm:grid-cols-2 gap-2 max-w-3xl mx-auto">
              {SUGGESTIONS.map(([fr, en]) => (
                <button key={fr} onClick={() => send({ message: lang === 'fr' ? fr : en })}
                  className="text-left text-sm rounded-2xl border border-[#2A2A45] bg-[#13132A] hover:border-violet-500/60 p-3 text-slate-300">
                  {lang === 'fr' ? fr : en}
                </button>
              ))}
            </div>
            {!engines.length && (
              <a href={`/${lang}/dashboard/integrations`} className="inline-block mt-5 text-xs text-violet-400">
                {lang === 'fr' ? 'Utiliser Claude, ChatGPT ou Gemini avec votre propre clé →' : 'Use Claude, ChatGPT or Gemini with your own key →'}
              </a>
            )}
          </div>
        ) : (
          <div className="space-y-3 max-w-3xl mx-auto">
            {items.map((it, i) => (
              <Fragment key={i}>
                {it.kind === 'user' && (
                  <div className="flex justify-end">
                    <div className="max-w-[85%] rounded-2xl rounded-br-md bg-violet-600/80 px-4 py-2.5 text-sm text-white whitespace-pre-wrap break-words">{it.text}</div>
                  </div>
                )}
                {it.kind === 'assistant' && (
                  <div className="flex gap-3">
                    <div className="shrink-0 w-7 h-7 rounded-full bg-gradient-to-br from-violet-500 to-pink-500 flex items-center justify-center text-xs">✦</div>
                    <div className="min-w-0 flex-1 text-sm text-slate-300 break-words"><Markdown text={it.text} /></div>
                  </div>
                )}
                {it.kind === 'tool' && <div className="pl-10"><ToolCard it={it} lang={lang} /></div>}
              </Fragment>
            ))}

            {pending.length > 0 && !busy && (
              <div className="ml-10 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4">
                <p className="text-sm font-semibold text-amber-200">
                  {lang === 'fr' ? '✋ L’assistant demande votre accord' : '✋ The assistant asks for your OK'}
                </p>
                {pending.map((p) => {
                  const [icon, fr, en] = TOOL_NAMES[p.name] ?? ['⚙️', p.title, p.title];
                  return (
                    <div key={p.id} className="mt-3 rounded-xl bg-black/30 p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm text-white">{icon} {lang === 'fr' ? fr : en}</span>
                        {pending.length > 1 && (
                          <span className="ml-auto flex gap-2">
                            <button onClick={() => send({ decisions: Object.fromEntries(pending.map((x) => [x.id, x.id === p.id ? 'allow' : 'deny'])) })}
                              className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs">{lang === 'fr' ? 'Autoriser seulement celle-ci' : 'Allow only this one'}</button>
                          </span>
                        )}
                      </div>
                      <ArgsSummary args={p.args} />
                    </div>
                  );
                })}
                <div className="flex flex-wrap gap-2 mt-4">
                  <button onClick={() => decideAll('allow')} className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold">
                    {lang === 'fr' ? (pending.length > 1 ? '✓ Tout autoriser' : '✓ Autoriser') : (pending.length > 1 ? '✓ Allow all' : '✓ Allow')}
                  </button>
                  <button onClick={() => decideAll('deny')} className="px-4 py-2 rounded-xl border border-[#2A2A45] text-slate-300 hover:text-white text-sm">
                    {lang === 'fr' ? 'Refuser' : 'Deny'}
                  </button>
                  <span className="text-[11px] text-slate-500 self-center">{lang === 'fr' ? 'ou écrivez ce que vous voulez changer' : 'or type what you want changed'}</span>
                </div>
              </div>
            )}

            {busy && (
              <div className="flex items-center gap-2 pl-10 text-xs text-slate-500">
                <span className="flex gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-violet-400 animate-bounce" />
                  <span className="w-1.5 h-1.5 rounded-full bg-violet-400 animate-bounce [animation-delay:120ms]" />
                  <span className="w-1.5 h-1.5 rounded-full bg-violet-400 animate-bounce [animation-delay:240ms]" />
                </span>
                {lang === 'fr' ? 'L’assistant travaille…' : 'The assistant is working…'}
              </div>
            )}
            {error && <div className="ml-10 p-3 rounded-xl bg-red-900/30 border border-red-800 text-red-300 text-sm">{error}</div>}
            <div ref={endRef} />
          </div>
        )}
      </div>

      <div className="sticky bottom-0 pb-2 bg-gradient-to-t from-[#0A0A18] via-[#0A0A18] to-transparent pt-2">
        <div className="max-w-3xl mx-auto flex gap-2 items-end">
          <textarea ref={boxRef} value={input} onChange={(e) => setInput(e.target.value)} rows={2} spellCheck lang={lang}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } }}
            placeholder={lang === 'fr' ? 'Écrivez votre demande…' : 'Type your request…'}
            title={lang === 'fr' ? 'Entrée pour envoyer, Maj+Entrée pour aller à la ligne' : 'Enter to send, Shift+Enter for a new line'}
            className={`${inputCls} resize-none flex-1 min-w-0`} />
          <button onClick={submit} disabled={busy || !input.trim()} className={`${btnPrimary} shrink-0 px-4 sm:px-5`} aria-label={lang === 'fr' ? 'Envoyer' : 'Send'}>
            <span className="sm:hidden">➤</span><span className="hidden sm:inline">{lang === 'fr' ? 'Envoyer' : 'Send'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
