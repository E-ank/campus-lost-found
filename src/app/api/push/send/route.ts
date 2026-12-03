import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { sendServerWebPush } from '@/lib/push-dispatcher';

interface SendPayload {
  title: string;
  body: string;
  url?: string;
  targetUserId?: string | null;
  targetRole?: string | null;
  tag?: string;
  type?: string;
}

const ALLOWED_TARGET_ROLES = new Set(['SATPAM', 'SUPERADMIN', 'MAHASISWA', 'DOSEN']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  try {
    const supabaseAuth = await createClient();
    const {
      data: { user },
    } = await supabaseAuth.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Tidak terautentikasi.' }, { status: 401 });
    }

    const { data: requester } = await supabaseAuth
      .from('profiles')
      .select('role, is_active')
      .eq('id', user.id)
      .maybeSingle();

    if (requester?.is_active === false) {
      return NextResponse.json({ error: 'Akun dinonaktifkan.' }, { status: 403 });
    }

    const isStaffUser = requester?.role === 'SUPERADMIN' || requester?.role === 'SATPAM';

    let payload: SendPayload;
    try {
      payload = (await request.json()) as SendPayload;
    } catch {
      return NextResponse.json({ error: 'Format payload tidak valid.' }, { status: 400 });
    }

    const title = String(payload.title || '').trim().slice(0, 120);
    const body = String(payload.body || '').trim().slice(0, 300);

    if (!title || !body) {
      return NextResponse.json({ error: 'Title dan body wajib ada' }, { status: 400 });
    }

    if (payload.targetUserId && !UUID_PATTERN.test(payload.targetUserId)) {
      return NextResponse.json({ error: 'Target user tidak valid.' }, { status: 400 });
    }

    if (payload.targetRole && !ALLOWED_TARGET_ROLES.has(payload.targetRole)) {
      return NextResponse.json({ error: 'Target peran tidak valid.' }, { status: 400 });
    }

    // Pengguna non-petugas dilarang broadcast massal ke seluruh mahasiswa/dosen.
    if (!isStaffUser) {
      if (!payload.targetUserId && !payload.targetRole) {
        return NextResponse.json({ error: 'Target notifikasi wajib ditentukan.' }, { status: 400 });
      }
      if (payload.targetRole && payload.targetRole !== 'SATPAM' && payload.targetRole !== 'SUPERADMIN') {
        return NextResponse.json(
          { error: 'Hanya petugas yang dapat mengirim broadcast ke peran umum.' },
          { status: 403 }
        );
      }
    }

    const result = await sendServerWebPush({
      title,
      body,
      url: payload.url,
      targetUserId: payload.targetUserId,
      targetRole: payload.targetRole,
      tag: payload.tag,
      type: payload.type,
    });

    return NextResponse.json(result);
  } catch (error) {
    console.error('Error saat mengirim background web push:', error);
    return NextResponse.json({ error: 'Gagal mengirim push' }, { status: 500 });
  }
}
