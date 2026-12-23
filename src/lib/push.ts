import { App, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { ObjectId } from 'mongodb';
import { config } from './config';
import { getDb } from './db';
import { isHuaweiPushConfigured, sendHuaweiDataPush } from './huawei';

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

/** Which push service owns a device token. */
export type PushProvider = 'fcm' | 'hms';

/** Why the status was requested; only live viewing asks for now. */
export type StatusRequestReason = 'live';

/** One group member's device that a push is addressed to. */
export interface PushTarget {
  userId: ObjectId;
  name: string;
  provider: PushProvider;
  token: string;
}

/** What the push service reported for one target. */
export interface PushTargetResult {
  userId: ObjectId;
  name: string;
  provider: PushProvider;
  /** The push service accepted the message for this device (it may still not deliver it). */
  accepted: boolean;
  messageId: string | null;
  errorCode: string | null;
}

export interface PushResult {
  sent: number;
  failed: number;
  /** True when a needed push service wasn't configured, so nothing was attempted. */
  skipped: boolean;
  /** One entry per target, in the same order as the targets given. */
  results: PushTargetResult[];
}

const FCM_BATCH_SIZE = 500;
const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

/**
 * Sends a silent data push asking each device to upload its current status
 * live, for about a minute. Tokens the push service reports as dead are
 * removed.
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
  const results: (PushTargetResult | undefined)[] = new Array(targets.length);
  const fcmTargets = targets
    .map((target, index) => ({ target, index }))
    .filter(entry => entry.target.provider === 'fcm');
  const hmsTargets = targets
    .map((target, index) => ({ target, index }))
    .filter(entry => entry.target.provider === 'hms');

  let sent = 0;
  let failed = 0;
  let skipped = targets.length > 0;
  const deadFcmTokens: string[] = [];
  const deadHmsTokens: string[] = [];

  if (fcmTargets.length > 0) {
    let app: App | null = null;
    let brokenConfig = false;
    try {
      app = getFirebaseApp();
    } catch (error) {
      console.error('Firebase configuration is invalid', error);
      brokenConfig = true;
    }
    if (!app) {
      if (brokenConfig) {
        failed += fcmTargets.length;
        for (const { target, index } of fcmTargets) {
          results[index] = {
            userId: target.userId,
            name: target.name,
            provider: target.provider,
            accepted: false,
            messageId: null,
            errorCode: 'FCM_SEND_FAILED',
          };
        }
      } else {
        console.warn('Push skipped: FIREBASE_SERVICE_ACCOUNT is not set');
        for (const { target, index } of fcmTargets) {
          results[index] = {
            userId: target.userId,
            name: target.name,
            provider: target.provider,
            accepted: false,
            messageId: null,
            errorCode: 'FCM_NOT_CONFIGURED',
          };
        }
      }
    } else {
      skipped = false;
      for (let start = 0; start < fcmTargets.length; start += FCM_BATCH_SIZE) {
        const batch = fcmTargets.slice(start, start + FCM_BATCH_SIZE);
        let response: Awaited<
          ReturnType<ReturnType<typeof getMessaging>['sendEachForMulticast']>
        >;
        try {
          response = await getMessaging(app).sendEachForMulticast({
            tokens: batch.map(entry => entry.target.token),
            data,
            // High priority so Android wakes the app even when it's in Doze.
            android: { priority: 'high', ttl: PUSH_TTL_MS },
            apns: {
              headers: { 'apns-priority': '5', 'apns-push-type': 'background' },
              payload: { aps: { contentAvailable: true } },
            },
          });
        } catch (error) {
          console.error('FCM send failed', error);
          failed += batch.length;
          for (const { target, index } of batch) {
            results[index] = {
              userId: target.userId,
              name: target.name,
              provider: target.provider,
              accepted: false,
              messageId: null,
              errorCode: 'FCM_SEND_FAILED',
            };
          }
          continue;
        }
        sent += response.successCount;
        failed += response.failureCount;
        response.responses.forEach((item, itemIndex) => {
          const { target, index } = batch[itemIndex];
          if (item.success) {
            results[index] = {
              userId: target.userId,
              name: target.name,
              provider: target.provider,
              accepted: true,
              messageId: item.messageId ?? null,
              errorCode: null,
            };
            return;
          }
          const errorCode = item.error?.code ?? 'messaging/unknown-error';
          results[index] = {
            userId: target.userId,
            name: target.name,
            provider: target.provider,
            accepted: false,
            messageId: null,
            errorCode,
          };
          if (DEAD_TOKEN_CODES.has(errorCode)) {
            deadFcmTokens.push(target.token);
          }
        });
      }
    }
  }

  if (hmsTargets.length > 0) {
    if (!isHuaweiPushConfigured()) {
      console.warn(
        'Push skipped: HUAWEI_APP_ID or HUAWEI_APP_SECRET is not set',
      );
      for (const { target, index } of hmsTargets) {
        results[index] = {
          userId: target.userId,
          name: target.name,
          provider: target.provider,
          accepted: false,
          messageId: null,
          errorCode: 'HMS_NOT_CONFIGURED',
        };
      }
    } else {
      skipped = false;
      for (const { target, index } of hmsTargets) {
        const outcome = await sendHuaweiDataPush(target.token, data);
        results[index] = {
          userId: target.userId,
          name: target.name,
          provider: target.provider,
          accepted: outcome.accepted,
          messageId: outcome.messageId,
          errorCode: outcome.errorCode,
        };
        if (outcome.accepted) {
          sent++;
        } else {
          failed++;
          if (outcome.deadToken) {
            deadHmsTokens.push(target.token);
          }
        }
      }
    }
  }

  if (deadFcmTokens.length > 0 || deadHmsTokens.length > 0) {
    const { users } = await getDb();
    if (deadFcmTokens.length > 0) {
      await users.updateMany(
        { fcmToken: { $in: deadFcmTokens } },
        { $set: { fcmToken: null } },
      );
    }
    if (deadHmsTokens.length > 0) {
      await users.updateMany(
        { hmsToken: { $in: deadHmsTokens } },
        { $set: { hmsToken: null } },
      );
    }
  }
  return {
    sent,
    failed,
    skipped,
    results: results as PushTargetResult[],
  };
}
