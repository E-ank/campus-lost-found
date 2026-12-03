import { NextResponse } from 'next/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/server';

export async function GET() {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Tidak terautentikasi.' }, { status: 401 });
    }

    const appMeta = (user.app_metadata ?? {}) as Record<string, unknown>;
    const providers = Array.isArray(appMeta.providers)
      ? appMeta.providers.map(String)
      : appMeta.provider
        ? [String(appMeta.provider)]
        : [];
    const isGooglePrimary = providers.includes('google') && !String(user.email || '').endsWith('@kampus.local');
    const linkedGoogleEmail =
      typeof appMeta.linked_google_email === 'string' && appMeta.linked_google_email.trim()
        ? appMeta.linked_google_email.trim()
        : isGooglePrimary
          ? user.email || null
          : null;

    return NextResponse.json({
      success: true,
      isGooglePrimary,
      linkedGoogleEmail,
      canLink: !isGooglePrimary,
      canUnlink: !isGooglePrimary && Boolean(appMeta.linked_google_email),
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Gagal memuat status tautan Google.' },
      { status: 500 }
    );
  }
}

export async function DELETE() {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Tidak terautentikasi.' }, { status: 401 });
    }

    const appMeta = (user.app_metadata ?? {}) as Record<string, unknown>;
    const providers = Array.isArray(appMeta.providers)
      ? appMeta.providers.map(String)
      : appMeta.provider
        ? [String(appMeta.provider)]
        : [];
    const isGooglePrimary = providers.includes('google') && !String(user.email || '').endsWith('@kampus.local');

    if (isGooglePrimary) {
      return NextResponse.json(
        { error: 'Akun Google utama tidak dapat memutuskan tautan Google.' },
        { status: 400 }
      );
    }

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !serviceKey) {
      return NextResponse.json({ error: 'Konfigurasi server Supabase belum lengkap.' }, { status: 500 });
    }

    const admin = createAdminClient(url, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const nextAppMeta = { ...appMeta };
    delete nextAppMeta.linked_google_email;
    delete nextAppMeta.linked_google_sub;

    const { error } = await admin.auth.admin.updateUserById(user.id, {
      app_metadata: nextAppMeta,
    });

    if (error) {
      return NextResponse.json({ error: `Gagal memutuskan tautan Google: ${error.message}` }, { status: 500 });
    }

    return NextResponse.json({
      ok: true,
      message: 'Tautan akun Google berhasil diputuskan. Anda tetap dapat masuk memakai akun kampus.',
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Gagal memutuskan tautan Google.' },
      { status: 500 }
    );
  }
}
