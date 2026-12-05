import { NextRequest, NextResponse } from 'next/server';
import { currentUser, unauthorized } from '@/lib/session';
import { agentGenerate } from '@/lib/agent-api';
import { apiError } from '@/lib/api-response';
import { imageToDataUri } from '@/lib/camera-effects';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Studio: generate an AI video with the user's own key (Kling, Veo, Replicate). Poll /api/projects/:id.
 * JSON = text → video; multipart with an "image" file = image → video (Replicate models such as Kling v2.1).
 */
export async function POST(req: NextRequest) {
  const user = await currentUser(); if (!user) return unauthorized();
  try {
    if ((req.headers.get('content-type') ?? '').includes('multipart/form-data')) {
      const fd = await req.formData();
      const img = fd.get('image');
      if (!(img instanceof File)) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
      let uri: string;
      try { uri = await imageToDataUri(Buffer.from(await img.arrayBuffer())); } catch (e) {
        const m = (e as Error).message;
        return NextResponse.json({ error: ['too_large', 'not_an_image'].includes(m) ? m : 'bad_image' }, { status: 400 });
      }
      const str = (k: string) => { const v = fd.get(k); return typeof v === 'string' && v ? v : undefined; };
      return NextResponse.json(await agentGenerate(user, {
        provider: str('provider'), prompt: str('prompt'), aspect: str('aspect'), duration: str('duration'), model: str('model'), title: str('title'),
      }, uri));
    }
    return NextResponse.json(await agentGenerate(user, await req.json().catch(() => ({}))));
  } catch (e) { return apiError(e); }
}
