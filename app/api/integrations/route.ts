import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized } from '@/lib/session';
import { rateLimit } from '@/lib/rate-limit';
import {
  listConnections, saveConnection, setModels, updateConnection, deleteConnection, PROVIDERS, MAX_KEYS_PER_PROVIDER, type Provider,
} from '@/lib/ai/providers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const isProvider = (p: unknown): p is Provider => PROVIDERS.includes(p as Provider);
const asId = (v: unknown): number | null => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

const SAVE_ERRORS: Record<string, number> = {
  invalid_key: 400, label_required: 400, model_required: 400, invalid_url: 400, https_only: 400, forbidden_host: 400,
  too_many_keys: 409, provider_unreachable: 503,
};

/** The user's AI connections — several keys per provider are possible (never the keys themselves). */
export async function GET() {
  const user = await currentUser(); if (!user) return unauthorized();
  return NextResponse.json({ connections: await listConnections(user.id), maxKeysPerProvider: MAX_KEYS_PER_PROVIDER });
}

/**
 * Add a key: { provider, key, label? } — checked with the provider before being stored encrypted. Adding a key to a
 * provider that already has one keeps both ("multi-API"). Custom API (any OpenAI-compatible AI):
 * { provider: 'custom', label, baseUrl, key, model? }.
 */
export async function POST(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  if (!rateLimit(`aikey:${user.id}`, 20, 10 * 60_000)) return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  const b = await req.json().catch(() => ({}));
  if (!isProvider(b.provider) || typeof b.key !== 'string') return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  try {
    return NextResponse.json({ connection: await saveConnection(user.id, b.provider, b.key, { label: b.label, baseUrl: b.baseUrl, model: b.model }) });
  } catch (e) {
    const m = (e as Error).message;
    const code = SAVE_ERRORS[m] ? m : 'provider_unreachable';
    return NextResponse.json({ error: code }, { status: SAVE_ERRORS[code] });
  }
}

/**
 * Change one key: { id, textModel?, videoModel?, label?, makeDefault? }.
 * Older clients may still send { provider, … } = the provider's default key.
 */
export async function PATCH(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  const b = await req.json().catch(() => ({}));
  const ref = asId(b.id) ?? (isProvider(b.provider) ? b.provider : null);
  if (ref === null) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  try {
    if (typeof b.textModel === 'string' || typeof b.videoModel === 'string') {
      await setModels(user.id, ref, typeof b.textModel === 'string' ? b.textModel : undefined, typeof b.videoModel === 'string' ? b.videoModel : undefined);
    }
    if (typeof ref === 'number' && (b.label !== undefined || b.makeDefault === true)) {
      await updateConnection(user.id, ref, { label: b.label, makeDefault: b.makeDefault === true });
    }
    return NextResponse.json({ connections: await listConnections(user.id) });
  } catch { return NextResponse.json({ error: 'not_connected' }, { status: 404 }); }
}

/** Remove one key (?id=) or every key of a provider (?provider=). */
export async function DELETE(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  const id = asId(req.nextUrl.searchParams.get('id'));
  const p = req.nextUrl.searchParams.get('provider');
  if (id === null && !isProvider(p)) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  await deleteConnection(user.id, id ?? (p as Provider));
  return NextResponse.json({ success: true });
}
