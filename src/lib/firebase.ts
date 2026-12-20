import { App, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { ObjectId } from 'mongodb';
import { config } from './config';
import { getDb } from './db';

function getFirebaseApp(): App | null {
  const raw = config.firebaseServiceAccount;
  if (!raw) {
    return null;
  }
  const existing = getApps()[0];
  if (existing) {
    return existing;
  }
  // Accepts the service account JSON as-is or base64-encoded, since multi-line
  // JSON is awkward to paste into hosting dashboards.
  const json = raw.trim().startsWith('{')
    ? raw
    : Buffer.from(raw, 'base64').toString('utf8');
  return initializeApp({ credential: cert(JSON.parse(json)) });
}

/** Why the status was requested; only live viewing asks for now. */
export type StatusRequestReason = 'live';

/** One group member's device that a push is addressed to. */
export interface PushTarget {
  userId: ObjectId;
  name: string;
  token: string;
}

/** What FCM reported for one target. */
export interface PushTargetResult {
  userId: ObjectId;
  name: string;
  /** FCM accepted the message for this device (it may still not deliver it). */
  accepted: boolean;
  messageId: string | null;
  errorCode: string | null;
}

export interface PushResult {
  sent: number;
  failed: number;
  /** True when Firebase isn't configured, so nothing was attempted. */
  skipped: boolean;
  /** One entry per target, in the same order as the targets given. */
  results: PushTargetResult[];
}

const FCM_NOT_CONFIGURED = 'FCM_NOT_CONFIGURED';
const FCM_BATCH_SIZE = 500;
const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

/**
 * Sends a silent data push asking each device to upload its current status
 * live, for about a minute. Tokens FCM reports as dead are removed.
 */
export function sendStatusRequest(
  targets: PushTarget[],
  reason: StatusRequestReason,
): Promise<PushResult> {
  return sendDataPush(targets, { type: 'STATUS_REQUEST', reason });
}

/**
 * Tells devices nobody is watching any more, so they end their live session
 * and its notification right away instead of when it times out.
 */
export function sendStatusStop(targets: PushTarget[]): Promise<PushResult> {
  return sendDataPush(targets, { type: 'STATUS_STOP' });
}

// A status push is only useful right away; a late one would wake a phone
// for nothing.
const PUSH_TTL_MS = 60 * 1000;

async function sendDataPush(
  targets: PushTarget[],
  data: Record<string, string>,
): Promise<PushResult> {
  const results: PushTargetResult[] = [];
  const app = getFirebaseApp();
  if (!app) {
    console.warn('Push skipped: FIREBASE_SERVICE_ACCOUNT is not set');
    for (const target of targets) {
      results.push({
        userId: target.userId,
        name: target.name,
        accepted: false,
        messageId: null,
        errorCode: FCM_NOT_CONFIGURED,
      });
    }
    return { sent: 0, failed: 0, skipped: true, results };
  }

  let sent = 0;
  let failed = 0;
  const deadTokens: string[] = [];

  for (let start = 0; start < targets.length; start += FCM_BATCH_SIZE) {
    const batch = targets.slice(start, start + FCM_BATCH_SIZE);
    const response = await getMessaging(app).sendEachForMulticast({
      tokens: batch.map(target => target.token),
      data,
      // High priority so Android wakes the app even when it's in Doze.
      android: { priority: 'high', ttl: PUSH_TTL_MS },
      apns: {
        headers: { 'apns-priority': '5', 'apns-push-type': 'background' },
        payload: { aps: { contentAvailable: true } },
      },
    });
    sent += response.successCount;
    failed += response.failureCount;
    response.responses.forEach((item, index) => {
      const target = batch[index];
      if (item.success) {
        results.push({
          userId: target.userId,
          name: target.name,
          accepted: true,
          messageId: item.messageId ?? null,
          errorCode: null,
        });
        return;
      }
      const errorCode = item.error?.code ?? 'messaging/unknown-error';
      results.push({
        userId: target.userId,
        name: target.name,
        accepted: false,
        messageId: null,
        errorCode,
      });
      if (DEAD_TOKEN_CODES.has(errorCode)) {
        deadTokens.push(target.token);
      }
    });
  }

  if (deadTokens.length > 0) {
    const { users } = await getDb();
    await users.updateMany(
      { fcmToken: { $in: deadTokens } },
      { $set: { fcmToken: null } },
    );
  }
  return { sent, failed, skipped: false, results };
}
