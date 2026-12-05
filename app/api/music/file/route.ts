import fs from 'fs';
import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized } from '@/lib/session';
import { musicFile } from '@/lib/music-ai';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Listen to / download one of the creator's generated tracks (?token=…&download=1). */
export async function GET(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  const f = musicFile(user.id, req.nextUrl.searchParams.get('token'));
  if (!f) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const headers: Record<string, string> = { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, no-store' };
  if (req.nextUrl.searchParams.get('download')) headers['Content-Disposition'] = 'attachment; filename="synthia-music.mp3"';
  return new NextResponse(fs.readFileSync(f), { headers });
}
