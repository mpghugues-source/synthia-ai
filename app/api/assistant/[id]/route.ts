import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized, notFound } from '@/lib/session';
import { isDraftId } from '@/lib/drafts';
import { loadConversation, deleteConversation, publicConversation } from '@/lib/assistant/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, ctx: Ctx) {
  const user = await currentUser();
  if (!user) return unauthorized();
  const { id } = await ctx.params;
  if (!isDraftId(id)) return notFound();
  const c = await loadConversation(user.id, id);
  if (!c) return notFound();
  return NextResponse.json({ conversation: await publicConversation(user.id, c) });
}

export async function DELETE(_req: NextRequest, ctx: Ctx) {
  const user = await currentUser();
  if (!user) return unauthorized();
  const { id } = await ctx.params;
  if (!isDraftId(id)) return notFound();
  return (await deleteConversation(user.id, id)) ? NextResponse.json({ ok: true }) : notFound();
}
