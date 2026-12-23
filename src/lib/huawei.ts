import { config } from './config';

/** Why Huawei Push Kit rejected a send, for the trigger log. */
export interface HuaweiPushOutcome {
  accepted: boolean;
  messageId: string | null;
  errorCode: string | null;
  /** True when Huawei says the device token itself is no longer valid. */
  deadToken: boolean;
}

interface CachedToken {
  appId: string;
  accessToken: string;
  expiresAt: number;
}

interface AccessTokenRequest {
  appId: string;
  request: Promise<string>;
}

interface HuaweiResponse {
  httpStatus: number;
  code: string | null;
  msg: string | null;
  requestId: string | null;
}

interface OAuthTokenResponse {
  access_token?: unknown;
  expires_in?: unknown;
  error?: unknown;
  error_description?: unknown;
}

interface SendMessageResponse {
  code?: unknown;
  msg?: unknown;
  requestId?: unknown;
}

const HUAWEI_SUCCESS = '80000000';
/** OAuth auth failure or expired token: refresh once and retry. */
const HUAWEI_AUTH_RETRY_CODES = new Set(['80200001', '80200003']);
/** Huawei's "invalid token" / "some tokens are illegal" responses. */
const HUAWEI_DEAD_TOKEN_CODES = new Set(['80100000', '80300007']);

let cachedToken: CachedToken | null = null;
let tokenRequest: AccessTokenRequest | null = null;

export function isHuaweiPushConfigured(): boolean {
  return !!(config.huaweiAppId && config.huaweiAppSecret);
}

async function requestAccessToken(appId: string, appSecret: string) {
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: appId,
    client_secret: appSecret,
  });
  const response = await fetch(config.huaweiAuthUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    cache: 'no-store',
  });
  const text = await response.text();
  let data: OAuthTokenResponse | null = null;
  try {
    data = JSON.parse(text) as OAuthTokenResponse;
  } catch {
    // Handled below as an auth failure.
  }
  if (
    !response.ok ||
    !data ||
    typeof data.access_token !== 'string' ||
    !data.access_token
  ) {
    const reason =
      (typeof data?.error_description === 'string' && data.error_description) ||
      (typeof data?.error === 'string' && data.error) ||
      `HTTP ${response.status}`;
    throw new Error(`Huawei OAuth failed: ${reason}`);
  }
  const expiresIn = Number(data.expires_in);
  const ttlSeconds = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600;
  // Refresh a little early so a request never starts with an expired token.
  const usableSeconds = Math.max(
    30,
    ttlSeconds - Math.min(300, Math.floor(ttlSeconds / 2)),
  );
  cachedToken = {
    appId,
    accessToken: data.access_token,
    expiresAt: Date.now() + usableSeconds * 1000,
  };
  return data.access_token;
}

async function getAccessToken(forceRefresh = false): Promise<string> {
  const appId = config.huaweiAppId;
  const appSecret = config.huaweiAppSecret;
  if (!appId || !appSecret) {
    throw new Error('HUAWEI_NOT_CONFIGURED');
  }
  if (forceRefresh) {
    cachedToken = null;
  }
  if (
    cachedToken &&
    cachedToken.appId === appId &&
    Date.now() < cachedToken.expiresAt
  ) {
    return cachedToken.accessToken;
  }
  if (!tokenRequest || tokenRequest.appId !== appId) {
    const request = requestAccessToken(appId, appSecret).finally(() => {
      if (tokenRequest?.request === request) {
        tokenRequest = null;
      }
    });
    tokenRequest = { appId, request };
  }
  return tokenRequest.request;
}

async function postHuaweiMessage(
  accessToken: string,
  token: string,
  data: Record<string, string>,
): Promise<HuaweiResponse> {
  const appId = config.huaweiAppId;
  const response = await fetch(
    `${config.huaweiPushUrl}/${encodeURIComponent(appId ?? '')}/messages:send`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json;charset=utf-8',
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        validate_only: false,
        message: {
          // Huawei's data payload is a JSON string of key/value pairs.
          data: JSON.stringify(data),
          token: [token],
          android: {
            // High urgency wakes the app so it can start its live session.
            urgency: 'HIGH',
            ttl: '60s',
          },
        },
      }),
      cache: 'no-store',
    },
  );
  const text = await response.text();
  let body: SendMessageResponse | null = null;
  try {
    body = JSON.parse(text) as SendMessageResponse;
  } catch {
    // Reported through the HTTP status below.
  }
  return {
    httpStatus: response.status,
    code:
      body?.code === undefined || body?.code === null
        ? null
        : String(body.code),
    msg: typeof body?.msg === 'string' ? body.msg : null,
    requestId: typeof body?.requestId === 'string' ? body.requestId : null,
  };
}

function failure(
  errorCode: string,
  deadToken = false,
): HuaweiPushOutcome {
  return { accepted: false, messageId: null, errorCode, deadToken };
}

/**
 * Sends one silent data message to one Huawei device. Huawei's send API
 * answers with a single result code, so one request per target keeps the
 * trigger log accurate about which phone was reached.
 */
export async function sendHuaweiDataPush(
  token: string,
  data: Record<string, string>,
): Promise<HuaweiPushOutcome> {
  let accessToken: string;
  try {
    accessToken = await getAccessToken();
  } catch (error) {
    console.warn(
      'Huawei push auth failed:',
      error instanceof Error ? error.message : error,
    );
    return failure('HMS_AUTH_FAILED');
  }

  let response: HuaweiResponse;
  try {
    response = await postHuaweiMessage(accessToken, token, data);
  } catch (error) {
    console.warn(
      'Huawei push request failed:',
      error instanceof Error ? error.message : error,
    );
    return failure('HMS_SEND_FAILED');
  }
  if (response.code && HUAWEI_AUTH_RETRY_CODES.has(response.code)) {
    try {
      accessToken = await getAccessToken(true);
    } catch (error) {
      console.warn(
        'Huawei push auth refresh failed:',
        error instanceof Error ? error.message : error,
      );
      return failure('HMS_AUTH_FAILED');
    }
    try {
      response = await postHuaweiMessage(accessToken, token, data);
    } catch (error) {
      console.warn(
        'Huawei push request failed:',
        error instanceof Error ? error.message : error,
      );
      return failure('HMS_SEND_FAILED');
    }
  }

  const succeeded =
    response.httpStatus >= 200 &&
    response.httpStatus < 300 &&
    response.code === HUAWEI_SUCCESS;
  if (succeeded) {
    return {
      accepted: true,
      messageId: response.requestId,
      errorCode: null,
      deadToken: false,
    };
  }

  const errorCode =
    response.code ??
    (response.httpStatus >= 200 && response.httpStatus < 300
      ? 'HMS_UNKNOWN_ERROR'
      : `HMS_HTTP_${response.httpStatus}`);
  console.warn(
    `Huawei push failed (${errorCode}): ${response.msg ?? 'no message'}`,
  );
  return failure(
    errorCode,
    response.code !== null && HUAWEI_DEAD_TOKEN_CODES.has(response.code),
  );
}
