import fs from 'fs';
import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized } from '@/lib/session';
import { getProject } from '@/lib/projects';
import { voicePathFor } from '@/lib/voiceover';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Download the voice-over alone (MP3) of one of the creator's voice-over projects. */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const user = await currentUser(); if (!user) return unauthorized();
  const { id } = await ctx.params;
  const p = /^[\w-]{8,64}$/.test(id) ? await getProject(id, user.id) : null;
  const file = p ? voicePathFor(p.id) : '';
  if (!p || !fs.existsSync(file)) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const name = (p.title ?? 'voix-off').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 60) || 'voix-off';
  return new NextResponse(fs.readFileSync(file), { headers: {
    'Content-Type': 'audio/mpeg', 'Content-Disposition': `attachment; filename="${encodeURIComponent(name)}.mp3"; filename*=UTF-8''${encodeURIComponent(name)}.mp3`,
    'Cache-Control': 'private, no-store' } });
}
