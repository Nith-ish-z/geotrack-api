function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function numberFrom(
  name: string,
  fallback: number,
  { allowZero = false }: { allowZero?: boolean } = {},
): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || (!allowZero && value <= 0)) {
    const kind = allowZero ? 'a non-negative' : 'a positive';
    throw new Error(`Environment variable ${name} must be ${kind} number`);
  }
  return value;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Getters so a missing variable fails the request that needs it, not the build.
export const config = {
  get mongoUri() {
    return required('MONGODB_URI');
  },
  get mongoDb() {
    return process.env.MONGODB_DB || 'geotracker';
  },
  get jwtSecret() {
    const secret = required('JWT_SECRET');
    if (secret.length < 32) {
      throw new Error('JWT_SECRET must be at least 32 characters');
    }
    return secret;
  },
  /**
   * How long an issued token is valid. 0 (default) makes it permanent: the
   * token never expires; the stored session still ends it on logout or on a
   * fresh login elsewhere.
   */
  get tokenTtlMs(): number | null {
    const days = numberFrom('JWT_EXPIRES_DAYS', 0, { allowZero: true });
    return days === 0 ? null : days * DAY_MS;
  },
  /** How long after expiry a token can still be swapped for a new one. */
  get tokenRenewGraceMs() {
    return numberFrom('JWT_RENEW_GRACE_DAYS', 30) * DAY_MS;
  },
  get inviteTtlMs() {
    return numberFrom('INVITE_CODE_TTL_SECONDS', 120) * 1000;
  },
  get groupMaxMembers() {
    return numberFrom('GROUP_MAX_MEMBERS', 6);
  },
  /** Minimum gap between "send your status" pushes to one group. */
  get livePushIntervalMs() {
    return numberFrom('LIVE_PUSH_INTERVAL_SECONDS', 20) * 1000;
  },
  get firebaseServiceAccount() {
    return process.env.FIREBASE_SERVICE_ACCOUNT || null;
  },
  /** AppGallery Connect app details for Huawei Push Kit (phones without GMS). */
  get huaweiAppId() {
    return process.env.HUAWEI_APP_ID || null;
  },
  get huaweiAppSecret() {
    return process.env.HUAWEI_APP_SECRET || null;
  },
  /** Overridable for local tests; production uses Huawei's public endpoints. */
  get huaweiAuthUrl() {
    return (
      process.env.HUAWEI_AUTH_URL ||
      'https://oauth-login.cloud.huawei.com/oauth2/v3/token'
    );
  },
  get huaweiPushUrl() {
    return (
      process.env.HUAWEI_PUSH_URL || 'https://push-api.cloud.huawei.com/v1'
    );
  },
  /** Timezone used to stamp trigger log lines, e.g. "Asia/Kolkata". */
  get triggerLogTimeZone() {
    return process.env.TRIGGER_LOG_TIMEZONE || 'Asia/Kolkata';
  },
  /** Optional path to also append trigger log lines to a file (local runs). */
  get triggerLogFile() {
    return process.env.TRIGGER_LOG_FILE || null;
  },
  /**
   * Postgres connection string for the trigger log. Without it the log still
   * prints to the server output, but /log has nothing to read.
   */
  get postgresUrl() {
    return process.env.POSTGRES_URL || process.env.DATABASE_URL || null;
  },
  /** Optional shared secret for GET /log; when set, ?token= must match it. */
  get logToken() {
    return process.env.LOG_TOKEN || null;
  },
  /**
   * The one login code every phone number accepts until an SMS provider is
   * wired in; see lib/otp.ts.
   */
  get staticOtp() {
    return process.env.STATIC_OTP || '1101';
  },
};

/**
 * A member shows as active (green dot) when their last report said the screen
 * was on and that report is at most this old. While anyone has the app open,
 * the others send an alive ping at least every 25 seconds, so this only
 * expires for phones that stopped answering.
 */
export const ACTIVE_WINDOW_MS = 60 * 1000;
/**
 * A member counts as "in the app" while its foreground heartbeat is at most
 * this old. Newer apps beat every 10 s, older ones every 30 s.
 */
export const IN_APP_WINDOW_MS = 40 * 1000;
/** Avatar upload limit, measured on the base64 text. */
export const AVATAR_MAX_BASE64_LENGTH = 200_000;
