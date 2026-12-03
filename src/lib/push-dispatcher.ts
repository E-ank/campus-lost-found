import webpush from 'web-push';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import { VAPID_PRIVATE_KEY, VAPID_PUBLIC_KEY, VAPID_SUBJECT } from '@/lib/push-server';
import {
  getMemorySubscriptions,
  isAllowedPushEndpoint,
  removeMemoryEndpoints,
} from '@/app/api/push/subscribe/route';

export interface ServerPushPayload {
  title: string;
  body: string;
  url?: string;
  targetUserId?: string | null;
  targetRole?: string | null;
  tag?: string;
  type?: string;
}

export interface ServerPushResult {
  success: boolean;
  skipped?: boolean;
  message?: string;
  deliveredToCount: number;
  failedCount: number;
}

export function sanitizePushUrl(input?: string): string {
  if (!input || !input.startsWith('/') || input.startsWith('//') || input.includes('\\')) {
    return '/';
  }
  return input.slice(0, 200);
}

export async function sendServerWebPush(payload: ServerPushPayload): Promise<ServerPushResult> {
  if (!VAPID_PRIVATE_KEY) {
    return {
      success: false,
      skipped: true,
      message: 'VAPID_PRIVATE_KEY belum dikonfigurasi di server.',
      deliveredToCount: 0,
      failedCount: 0,
    };
  }

  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

  const title = String(payload.title || '').trim().slice(0, 120);
  const body = String(payload.body || '').trim().slice(0, 300);
  if (!title || !body) {
    return {
      success: false,
      message: 'Title dan body wajib diisi.',
      deliveredToCount: 0,
      failedCount: 0,
    };
  }

  const targetUrl = sanitizePushUrl(payload.url);
  const subsToSend: webpush.PushSubscription[] = [];
  const endpointsToRemove: string[] = [];

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (url && serviceKey) {
    const admin = createAdminClient(url, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    try {
      let query = admin.from('push_subscriptions').select('subscription, user_id, role');
      if (payload.targetUserId) {
        query = query.eq('user_id', payload.targetUserId);
      } else if (payload.targetRole) {
        query = query.eq('role', payload.targetRole);
      }
      const { data } = await query;
      if (data && data.length > 0) {
        for (const row of data) {
          const sub = row.subscription as webpush.PushSubscription | undefined;
          if (sub?.endpoint && isAllowedPushEndpoint(sub.endpoint)) {
            subsToSend.push(sub);
          }
        }
      }
    } catch {
      // Fallback ke penyimpanan memori jika tabel belum tersedia.
    }
  }

  const memorySubs = getMemorySubscriptions();
  for (const item of memorySubs) {
    if (!isAllowedPushEndpoint(item.endpoint)) continue;
    if (payload.targetUserId && item.userId === payload.targetUserId) {
      subsToSend.push(item.subscription as webpush.PushSubscription);
    } else if (payload.targetRole && item.role === payload.targetRole) {
      subsToSend.push(item.subscription as webpush.PushSubscription);
    } else if (!payload.targetUserId && !payload.targetRole) {
      subsToSend.push(item.subscription as webpush.PushSubscription);
    }
  }

  const uniqueSubs = new Map<string, webpush.PushSubscription>();
  for (const sub of subsToSend) {
    if (sub && sub.endpoint) {
      uniqueSubs.set(sub.endpoint, sub);
    }
  }

  const notifId = payload.tag || `notif_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const notificationPayload = JSON.stringify({
    id: notifId,
    title,
    body,
    url: targetUrl,
    type: payload.type || 'CLAIM_DECIDED',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: notifId,
  });

  let deliveredCount = 0;
  let failedCount = 0;

  const sendPromises = Array.from(uniqueSubs.values()).map(async (sub) => {
    try {
      await webpush.sendNotification(sub, notificationPayload, {
        TTL: 86400,
        urgency: 'high',
      });
      deliveredCount += 1;
    } catch (err: unknown) {
      failedCount += 1;
      const error = err as { statusCode?: number };
      if (error.statusCode === 404 || error.statusCode === 410) {
        endpointsToRemove.push(sub.endpoint);
      }
    }
  });

  await Promise.allSettled(sendPromises);

  if (endpointsToRemove.length > 0) {
    removeMemoryEndpoints(endpointsToRemove);
    if (url && serviceKey) {
      try {
        const admin = createAdminClient(url, serviceKey, {
          auth: { autoRefreshToken: false, persistSession: false },
        });
        await admin.from('push_subscriptions').delete().in('endpoint', endpointsToRemove);
      } catch {
        // Abaikan kegagalan pembersihan endpoint usang.
      }
    }
  }

  return {
    success: deliveredCount > 0 || uniqueSubs.size === 0,
    deliveredToCount: deliveredCount,
    failedCount,
  };
}
