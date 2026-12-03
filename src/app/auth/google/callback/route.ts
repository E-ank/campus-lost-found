import crypto from 'crypto';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { createClient as createAdminClient, type SupabaseClient, type User } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/server';

interface GoogleIdTokenPayload {
  sub?: string;
  email?: string;
  email_verified?: boolean;
  aud?: string;
  nonce?: string;
  name?: string;
  picture?: string;
}

function sanitizeNextPath(nextParam: string | undefined): string {
  if (!nextParam || !nextParam.startsWith('/') || nextParam.startsWith('//') || nextParam.includes('\\')) {
    return '/';
  }
  return nextParam;
}

function redirectWithStateCleanup(targetUrl: string): NextResponse {
  const response = NextResponse.redirect(targetUrl);
  response.cookies.delete('google_oauth_state');
  return response;
}

function decodeJwtPayload(token: string): GoogleIdTokenPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    return JSON.parse(json) as GoogleIdTokenPayload;
  } catch {
    return null;
  }
}

async function listAllAuthUsers(admin: SupabaseClient): Promise<User[]> {
  const all: User[] = [];
  let page = 1;
  while (page <= 10) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error || !data?.users?.length) break;
    all.push(...data.users);
    if (data.users.length < 200) break;
    page += 1;
  }
  return all;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const origin = url.origin;
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const oauthError = url.searchParams.get('error');

  const cookieStore = await cookies();
  const rawCookie = cookieStore.get('google_oauth_state')?.value;

  let savedState = '';
  let rawNonce = '';
  let nextPath = '/';
  let mode: 'login' | 'link' = 'login';
  if (rawCookie) {
    try {
      const parsed = JSON.parse(rawCookie) as {
        state?: string;
        rawNonce?: string;
        next?: string;
        mode?: string;
      };
      savedState = parsed.state || '';
      rawNonce = parsed.rawNonce || '';
      nextPath = sanitizeNextPath(parsed.next);
      mode = parsed.mode === 'link' ? 'link' : 'login';
    } catch {
      return redirectWithStateCleanup(`${origin}/login?error=oauth_state_invalid`);
    }
  }

  const errorBase = mode === 'link' ? `${origin}/akun/pengaturan?googleLinkError=` : `${origin}/login?error=`;

  if (oauthError || !code || !state) {
    return redirectWithStateCleanup(`${errorBase}google_cancelled`);
  }

  if (!rawCookie) {
    return redirectWithStateCleanup(`${errorBase}oauth_state_missing`);
  }

  if (!savedState || savedState !== state) {
    return redirectWithStateCleanup(`${errorBase}oauth_state_mismatch`);
  }

  const clientId = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return redirectWithStateCleanup(`${errorBase}google_secret_missing`);
  }

  // Tukar authorization code dengan id_token langsung dari endpoint resmi Google via HTTPS.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let tokenRes: Response;
  try {
    tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: controller.signal,
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: `${origin}/auth/google/callback`,
        grant_type: 'authorization_code',
      }),
    });
  } catch (err) {
    console.error('Google token exchange request error:', err);
    return redirectWithStateCleanup(`${errorBase}google_token_failed`);
  } finally {
    clearTimeout(timer);
  }

  if (!tokenRes.ok) {
    console.error('Google token exchange failed:', await tokenRes.text());
    return redirectWithStateCleanup(`${errorBase}google_token_failed`);
  }

  const tokenJson = (await tokenRes.json()) as { id_token?: string };
  if (!tokenJson.id_token) {
    return redirectWithStateCleanup(`${errorBase}google_id_token_missing`);
  }

  const idTokenPayload = decodeJwtPayload(tokenJson.id_token);
  const expectedHashedNonce = rawNonce
    ? crypto.createHash('sha256').update(rawNonce).digest('hex')
    : '';
  const googleEmail = idTokenPayload?.email?.trim().toLowerCase() || '';
  const googleSub = idTokenPayload?.sub?.trim() || '';
  const isTokenValid = Boolean(
    idTokenPayload &&
      idTokenPayload.aud === clientId &&
      idTokenPayload.email_verified === true &&
      googleEmail &&
      googleSub &&
      (!expectedHashedNonce || idTokenPayload.nonce === expectedHashedNonce)
  );

  const supabase = await createClient();
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const admin =
    supabaseUrl && serviceKey
      ? createAdminClient(supabaseUrl, serviceKey, {
          auth: { autoRefreshToken: false, persistSession: false },
        })
      : null;

  // MODE LINK: Tautkan akun Google ke akun SIAKAD / petugas yang sedang login.
  if (mode === 'link') {
    if (!isTokenValid || !admin) {
      return redirectWithStateCleanup(`${origin}/akun/pengaturan?googleLinkError=google_link_failed`);
    }

    const {
      data: { user: currentUser },
    } = await supabase.auth.getUser();

    if (!currentUser) {
      return redirectWithStateCleanup(`${origin}/login?error=auth_callback_failed`);
    }

    const allUsers = await listAllAuthUsers(admin);
    const conflictUser = allUsers.find((u) => {
      if (u.id === currentUser.id) return false;
      const appMeta = (u.app_metadata ?? {}) as Record<string, unknown>;
      const linkedEmail =
        typeof appMeta.linked_google_email === 'string'
          ? appMeta.linked_google_email.trim().toLowerCase()
          : '';
      const linkedSub = typeof appMeta.linked_google_sub === 'string' ? appMeta.linked_google_sub.trim() : '';
      const primaryEmail = (u.email || '').trim().toLowerCase();
      return (
        (linkedSub && linkedSub === googleSub) ||
        (linkedEmail && linkedEmail === googleEmail) ||
        primaryEmail === googleEmail
      );
    });

    if (conflictUser) {
      return redirectWithStateCleanup(`${origin}/akun/pengaturan?googleLinkError=google_already_used`);
    }

    const existingAppMeta = (currentUser.app_metadata ?? {}) as Record<string, unknown>;
    const { error: linkErr } = await admin.auth.admin.updateUserById(currentUser.id, {
      app_metadata: {
        ...existingAppMeta,
        linked_google_email: googleEmail,
        linked_google_sub: googleSub,
      },
    });

    if (linkErr) {
      console.error('Failed to link Google account to SIAKAD user:', linkErr.message);
      return redirectWithStateCleanup(`${origin}/akun/pengaturan?googleLinkError=google_link_failed`);
    }

    // Sinkronkan email_personal di profiles jika masih kosong.
    const { data: ownProfile } = await admin
      .from('profiles')
      .select('email_personal')
      .eq('id', currentUser.id)
      .maybeSingle();

    if (!ownProfile?.email_personal || !String(ownProfile.email_personal).trim()) {
      await admin
        .from('profiles')
        .update({ email_personal: googleEmail, updated_at: new Date().toISOString() })
        .eq('id', currentUser.id);
    }

    const separator = nextPath.includes('?') ? '&' : '?';
    return redirectWithStateCleanup(`${origin}${nextPath}${separator}googleLinked=1`);
  }

  // MODE LOGIN: Jika email/sub Google tertaut ke akun SIAKAD lama, masuk langsung ke akun SIAKAD tersebut.
  if (isTokenValid && admin) {
    try {
      const allUsers = await listAllAuthUsers(admin);
      let linkedSiakadUser = allUsers.find((u) => {
        const appMeta = (u.app_metadata ?? {}) as Record<string, unknown>;
        const linkedSub = typeof appMeta.linked_google_sub === 'string' ? appMeta.linked_google_sub.trim() : '';
        const linkedEmail =
          typeof appMeta.linked_google_email === 'string'
            ? appMeta.linked_google_email.trim().toLowerCase()
            : '';
        return (linkedSub && linkedSub === googleSub) || (linkedEmail && linkedEmail === googleEmail);
      });

      // Fallback otomatis: jika belum ada akun Google terpisah dengan email ini,
      // cek apakah ada tepat 1 akun SIAKAD aktif (@kampus.local) yang email_personal-nya sama.
      if (!linkedSiakadUser) {
        const hasStandaloneGoogleAccount = allUsers.some(
          (u) => (u.email || '').trim().toLowerCase() === googleEmail
        );
        if (!hasStandaloneGoogleAccount) {
          const { data: matchedProfiles } = await admin
            .from('profiles')
            .select('id, is_active')
            .ilike('email_personal', googleEmail);

          const activeSiakadCandidates = (matchedProfiles ?? [])
            .filter((p) => p.is_active !== false)
            .map((p) => allUsers.find((u) => u.id === p.id && String(u.email || '').endsWith('@kampus.local')))
            .filter((u): u is User => Boolean(u));

          if (activeSiakadCandidates.length === 1) {
            linkedSiakadUser = activeSiakadCandidates[0];
            const existingAppMeta = (linkedSiakadUser.app_metadata ?? {}) as Record<string, unknown>;
            await admin.auth.admin.updateUserById(linkedSiakadUser.id, {
              app_metadata: {
                ...existingAppMeta,
                linked_google_email: googleEmail,
                linked_google_sub: googleSub,
              },
            });
          }
        }
      }

      if (linkedSiakadUser && linkedSiakadUser.email) {
        const { data: siakadProfile } = await admin
          .from('profiles')
          .select('is_active, role')
          .eq('id', linkedSiakadUser.id)
          .maybeSingle();

        if (siakadProfile?.is_active === false) {
          return redirectWithStateCleanup(`${origin}/login?error=account_disabled`);
        }

        const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
          type: 'magiclink',
          email: linkedSiakadUser.email,
        });

        const hashedToken = linkData?.properties?.hashed_token;
        if (!linkError && hashedToken) {
          const { error: otpErr } = await supabase.auth.verifyOtp({
            token_hash: hashedToken,
            type: 'magiclink',
          });
          if (!otpErr) {
            const roleDestination =
              nextPath !== '/'
                ? nextPath
                : siakadProfile?.role === 'SATPAM'
                  ? '/satpam'
                  : siakadProfile?.role === 'SUPERADMIN'
                    ? '/admin'
                    : '/';
            return redirectWithStateCleanup(`${origin}${roleDestination}`);
          }
          console.error('SIAKAD Google verifyOtp failed:', otpErr.message);
        }
      }
    } catch (bridgeErr) {
      console.warn('SIAKAD Google bridge lookup warning:', bridgeErr);
    }
  }

  // Alur standar: Masuk / Daftar dengan Google via Supabase Auth
  const { data, error } = await supabase.auth.signInWithIdToken({
    provider: 'google',
    token: tokenJson.id_token,
    ...(rawNonce ? { nonce: rawNonce } : {}),
  });

  if (error || !data.user) {
    console.error('Supabase signInWithIdToken failed:', error?.message);
    return redirectWithStateCleanup(`${origin}/login?error=supabase_google_signin_failed`);
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('id')
    .eq('id', data.user.id)
    .maybeSingle();

  if (!profile) {
    const userMeta = data.user.user_metadata || {};
    const fallbackName =
      userMeta.full_name ||
      userMeta.name ||
      data.user.email?.split('@')[0] ||
      'Mahasiswa';
    const avatarUrl = userMeta.avatar_url || userMeta.picture || null;

    const { error: upsertErr } = await supabase.from('profiles').upsert(
      {
        id: data.user.id,
        role: 'MAHASISWA',
        role_label: 'Mahasiswa',
        name: fallbackName,
        identifier: '-',
        id_type: 'NIM',
        department: 'Belum diisi',
        phone: '-',
        avatar_bg: 'bg-blue-600',
        avatar_url: avatarUrl,
        email_personal: data.user.email ?? '',
        must_change_password: false,
        profile_completed: false,
        is_active: true,
      },
      { onConflict: 'id' }
    );
    if (upsertErr) {
      console.warn('Google callback profile upsert warning:', upsertErr.message);
    }
  }

  return redirectWithStateCleanup(`${origin}${nextPath}`);
}
