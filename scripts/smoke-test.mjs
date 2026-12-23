// `npm run test:smoke` — end-to-end check of the API against an in-memory
// MongoDB: login, token rules, invites, the 6-member cap, status sharing.
//
// By default it boots its own server. To test one that is already running
// (Next allows only one dev server per folder), point it there instead:
//   SMOKE_BASE_URL=http://localhost:3000 SMOKE_MONGODB_URI=mongodb://... npm run test:smoke
// (plus SMOKE_MONGODB_DB if that server is not using the default database name)
// The target must use the dev settings from local-server.mjs.
// The trigger log lives in Postgres. Set POSTGRES_URL (or SMOKE_POSTGRES_URL)
// to also run its checks against that database; without one they are skipped
// and the server simply doesn't store the log.
import assert from 'node:assert/strict';
import http from 'node:http';
import { SignJWT } from 'jose';
import { MongoClient, ObjectId } from 'mongodb';
import pg from 'pg';
import { DEV_ENV, startLocalServer, waitUntilReady } from './local-server.mjs';

// Postgres for the trigger log. A URL given only as SMOKE_POSTGRES_URL is
// passed through as POSTGRES_URL so a server started by this script sees it too.
const postgresUrl =
  process.env.POSTGRES_URL || process.env.SMOKE_POSTGRES_URL || null;
if (!process.env.POSTGRES_URL && process.env.SMOKE_POSTGRES_URL) {
  process.env.POSTGRES_URL = process.env.SMOKE_POSTGRES_URL;
}

function createLogPool(url) {
  const parsed = new URL(url);
  const sslmode = parsed.searchParams.get('sslmode');
  parsed.searchParams.delete('sslmode');
  return new pg.Pool({
    connectionString: parsed.toString(),
    ssl:
      sslmode && sslmode !== 'disable'
        ? { rejectUnauthorized: false }
        : undefined,
  });
}

const logDb = postgresUrl ? createLogPool(postgresUrl) : null;

/**
 * Fake Huawei OAuth + Push Kit service for local runs, so HMS pushes are
 * exercised end to end without real Huawei credentials.
 */
async function startMockHuawei() {
  const state = {
    authCalls: 0,
    // Every messages:send request, in order, with the code the fake replied.
    pushes: [],
    forceExpiredOnce: false,
  };
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString('utf8');
    const json = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };

    if (request.method === 'POST' && request.url === '/oauth2/token') {
      state.authCalls++;
      const form = new URLSearchParams(body);
      if (
        form.get('grant_type') !== 'client_credentials' ||
        form.get('client_id') !== 'mock-app-id' ||
        form.get('client_secret') !== 'mock-app-secret'
      ) {
        json(401, {
          error: 'invalid_client',
          error_description: 'bad Huawei credentials',
        });
        return;
      }
      json(200, {
        access_token: `mock-access-${state.authCalls}`,
        expires_in: 3600,
      });
      return;
    }

    const match = request.url?.match(/^\/v1\/([^/]+)\/messages:send$/);
    if (request.method === 'POST' && match) {
      const appId = decodeURIComponent(match[1]);
      const authorization = request.headers.authorization ?? null;
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        json(200, { code: '80100003', msg: 'Message structure error' });
        return;
      }
      const message = parsed?.message ?? {};
      const token = Array.isArray(message.token) ? message.token[0] : null;
      const entry = {
        appId,
        authorization,
        token,
        data: message.data ?? null,
        urgency: message.android?.urgency ?? null,
        ttl: message.android?.ttl ?? null,
        responseCode: null,
      };
      state.pushes.push(entry);

      if (state.forceExpiredOnce) {
        state.forceExpiredOnce = false;
        entry.responseCode = '80200003';
        json(200, {
          code: '80200003',
          msg: 'Oauth Token expired',
          requestId: `mock-${state.pushes.length}`,
        });
        return;
      }
      if (
        !authorization ||
        authorization !== `Bearer mock-access-${state.authCalls}`
      ) {
        entry.responseCode = '80200001';
        json(200, {
          code: '80200001',
          msg: 'Oauth authentication error',
          requestId: `mock-${state.pushes.length}`,
        });
        return;
      }
      if (typeof token === 'string' && token.startsWith('dead-')) {
        entry.responseCode = '80300007';
        json(200, {
          code: '80300007',
          msg: 'Invalid Token',
          requestId: `mock-${state.pushes.length}`,
        });
        return;
      }
      entry.responseCode = '80000000';
      json(200, {
        code: '80000000',
        msg: 'Success',
        requestId: `mock-${state.pushes.length}`,
      });
      return;
    }

    json(404, { code: '404', msg: 'not found' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    state,
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections?.();
      }),
  };
}

const mockHuawei = process.env.SMOKE_BASE_URL ? null : await startMockHuawei();
const server = process.env.SMOKE_BASE_URL
  ? {
      baseUrl: process.env.SMOKE_BASE_URL,
      mongoUri: process.env.SMOKE_MONGODB_URI,
      stop: async () => {},
    }
  : await startLocalServer({
      port: 3199,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: mockHuawei
        ? {
            FIREBASE_SERVICE_ACCOUNT: '',
            HUAWEI_APP_ID: 'mock-app-id',
            HUAWEI_APP_SECRET: 'mock-app-secret',
            HUAWEI_AUTH_URL: `${mockHuawei.url}/oauth2/token`,
            HUAWEI_PUSH_URL: `${mockHuawei.url}/v1`,
          }
        : {},
    });
// Fresh phone numbers every run, so a reused database can't collide.
const run = String(Date.now()).slice(-6);
const mongo = await new MongoClient(server.mongoUri).connect();
const db = mongo.db(process.env.SMOKE_MONGODB_DB || DEV_ENV.MONGODB_DB);
const users = db.collection('users');
const groups = db.collection('groups');

/** A logged-in test user that tracks token renewals like the app does. */
function client(phone) {
  const self = {
    phone,
    token: null,
    id: null,
    async call(method, path, body, token = self.token) {
      const response = await fetch(server.baseUrl + path, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(token && { authorization: `Bearer ${token}` }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const renewed = response.headers.get('x-auth-token');
      if (renewed && token === self.token) {
        self.token = renewed;
      }
      const isJson = response.headers
        .get('content-type')
        ?.includes('application/json');
      return {
        status: response.status,
        renewed,
        body: isJson ? await response.json() : await response.arrayBuffer(),
      };
    },
    async login(name) {
      const result = await self.call(
        'POST',
        '/api/auth/login',
        { phone, otp: OTP },
        null,
      );
      assert.equal(result.status, 200, JSON.stringify(result.body));
      self.token = result.body.token;
      self.id = result.body.user.id;
      if (name) {
        await self.call('PATCH', '/api/me', { name });
      }
      return result.body;
    },
  };
  return self;
}

const signToken = (sub, jti, expiresAt) =>
  new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setJti(jti)
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(new TextEncoder().encode(DEV_ENV.JWT_SECRET));

/** The fixed login code; see src/lib/otp.ts. */
const OTP = '1101';

const tests = [];
const test = (name, run) => tests.push({ name, run });

const people = Array.from({ length: 8 }, (_, i) => client(`+1555${run}0${i}`));
const [admin, bob, cara, dan, eve, fay, gus, hal] = people;

test('login creates a user with an empty name and no group', async () => {
  const body = await admin.login();
  assert.equal(body.user.name, '');
  assert.equal(body.group, null);
  assert.equal(body.canInvite, true);
  assert.equal(body.members.length, 1);
  await admin.call('PATCH', '/api/me', { name: 'Admin' });
});

test('login needs the right code for the number', async () => {
  const asked = await bob.call(
    'POST',
    '/api/auth/request-otp',
    { phone: bob.phone },
    null,
  );
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.equal(asked.body.codeLength, 4);

  const login = otp =>
    bob.call('POST', '/api/auth/login', { phone: bob.phone, otp }, null);
  const wrong = await login('0000');
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error.code, 'INVALID_OTP');
  assert.equal((await login('11011')).status, 401);
  assert.equal((await login(undefined)).status, 400);
  assert.equal(
    await users.countDocuments({ phone: bob.phone }),
    0,
    'a failed login creates no user',
  );

  const badPhone = await bob.call(
    'POST',
    '/api/auth/request-otp',
    { phone: '12345' },
    null,
  );
  assert.equal(badPhone.status, 400);
});

test('requests without a valid token are rejected', async () => {
  assert.equal(
    (await admin.call('GET', '/api/me', undefined, null)).status,
    401,
  );
  const garbage = await admin.call('GET', '/api/me', undefined, 'not-a-jwt');
  assert.equal(garbage.body.error.code, 'INVALID_TOKEN');
  const forged = await signToken(
    admin.id,
    'made-up',
    new Date(Date.now() + 60_000),
  );
  assert.equal(
    (await admin.call('GET', '/api/me', undefined, forged)).status,
    401,
  );
});

test('logging in again invalidates the earlier token', async () => {
  const oldToken = admin.token;
  await admin.login();
  assert.equal(
    (await admin.call('GET', '/api/me', undefined, oldToken)).status,
    401,
  );
  assert.equal((await admin.call('GET', '/api/me')).status, 200);
});

test('an expired current token is replaced on the next request', async () => {
  const jti = 'expired-current';
  await users.updateOne(
    { _id: new ObjectId(admin.id) },
    { $set: { 'session.jti': jti } },
  );
  const expired = await signToken(admin.id, jti, new Date(Date.now() - 60_000));
  admin.token = expired;
  const result = await admin.call('GET', '/api/me');
  assert.equal(result.status, 200);
  assert.ok(result.renewed, 'response carries a replacement token');
  assert.notEqual(admin.token, expired);
  // The new token works, and the old one still does briefly for requests
  // that were already in flight.
  assert.equal((await admin.call('GET', '/api/me')).status, 200);
  const late = await admin.call('GET', '/api/me', undefined, expired);
  assert.equal(late.status, 200);
  assert.equal(late.renewed, null);
});

test('a token expired past the grace period forces a new login', async () => {
  const jti = 'expired-long-ago';
  await users.updateOne(
    { _id: new ObjectId(admin.id) },
    { $set: { 'session.jti': jti } },
  );
  const longAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
  const stale = await signToken(admin.id, jti, longAgo);
  const result = await admin.call('GET', '/api/me', undefined, stale);
  assert.equal(result.status, 401);
  assert.equal(result.body.error.code, 'TOKEN_EXPIRED');
  await admin.login();
});

let code;
test('generating a code creates a group with the user as creator', async () => {
  const result = await admin.call('POST', '/api/group/invite');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  code = result.body.code;
  assert.match(code, /^[A-Z2-9]{6}$/);
  const ttl = new Date(result.body.expiresAt) - Date.now();
  assert.ok(ttl > 110_000 && ttl <= 120_000, `expires in 2 minutes (${ttl}ms)`);

  const view = (await admin.call('GET', '/api/group')).body;
  assert.equal(view.group.isCreator, true);
  assert.equal(view.group.invite.code, code);
  assert.match(view.group.id, /^[A-Za-z0-9_-]{12}$/);
});

test('a wrong code is rejected', async () => {
  await bob.login('Bob');
  const result = await bob.call('POST', '/api/group/join', { code: 'ZZZZZZ' });
  assert.equal(result.status, 404);
  assert.equal(result.body.error.code, 'INVALID_CODE');
});

test('several people can join on one code, typed in any case', async () => {
  const first = await bob.call('POST', '/api/group/join', {
    code: code.toLowerCase(),
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  await cara.login('Cara');
  const second = await cara.call('POST', '/api/group/join', { code });
  assert.equal(second.status, 200);
  assert.equal(second.body.group.memberCount, 3);
  assert.equal(second.body.canInvite, false);
  assert.equal(second.body.group.invite, null, 'members never see the code');
});

test("a member of someone else's group cannot generate a code", async () => {
  const result = await bob.call('POST', '/api/group/invite');
  assert.equal(result.status, 403);
  assert.equal(result.body.error.code, 'NOT_GROUP_CREATOR');
});

test('a member cannot join a second group', async () => {
  await hal.login('Hal');
  const other = (await hal.call('POST', '/api/group/invite')).body.code;
  const result = await bob.call('POST', '/api/group/join', { code: other });
  assert.equal(result.status, 409);
  assert.equal(result.body.error.code, 'ALREADY_IN_GROUP');
});

test('an expired code stops working and the creator can make another', async () => {
  await groups.updateOne(
    { 'invite.code': code },
    { $set: { 'invite.expiresAt': new Date(Date.now() - 1000) } },
  );
  await dan.login('Dan');
  const expired = await dan.call('POST', '/api/group/join', { code });
  assert.equal(expired.body.error.code, 'INVALID_CODE');

  const fresh = await admin.call('POST', '/api/group/invite');
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.body.code, code);
  code = fresh.body.code;
  assert.equal(
    (await dan.call('POST', '/api/group/join', { code })).status,
    200,
  );
});

test('someone alone in their own group can still join another', async () => {
  // Hal created a group above and nobody joined it.
  const result = await hal.call('POST', '/api/group/join', { code });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.group.isCreator, false);
  assert.equal(
    await groups.countDocuments({ creatorId: new ObjectId(hal.id) }),
    0,
    'the empty group is removed',
  );
});

test('a group holds at most 6 members including the creator', async () => {
  await eve.login('Eve');
  assert.equal(
    (await eve.call('POST', '/api/group/join', { code })).status,
    200,
  );
  await fay.login('Fay');
  const seventh = await fay.call('POST', '/api/group/join', { code });
  assert.equal(seventh.status, 409);
  assert.equal(seventh.body.error.code, 'GROUP_FULL');
  const more = await admin.call('POST', '/api/group/invite');
  assert.equal(more.body.error.code, 'GROUP_FULL');
});

test('racing joins cannot overfill a group', async () => {
  await gus.login('Gus');
  const gusCode = (await gus.call('POST', '/api/group/invite')).body.code;
  const crowd = Array.from({ length: 9 }, (_, i) => client(`+1555${run}1${i}`));
  await Promise.all(crowd.map((person, i) => person.login(`Racer ${i}`)));
  const results = await Promise.all(
    crowd.map(person =>
      person.call('POST', '/api/group/join', { code: gusCode }),
    ),
  );
  assert.equal(results.filter(r => r.status === 200).length, 5);
  assert.equal(results.filter(r => r.status === 409).length, 4);
  const group = await groups.findOne({ creatorId: new ObjectId(gus.id) });
  assert.equal(group.memberIds.length, 6);
});

test('status uploads are shared with the group, own row first', async () => {
  const upload = await bob.call('POST', '/api/me/status', {
    battery: 84,
    charging: true,
    soundMode: 'silent',
    screenOn: false,
    location: { latitude: 37.7815, longitude: -122.4232, accuracy: 12 },
  });
  assert.equal(upload.status, 200, JSON.stringify(upload.body));

  const view = (await admin.call('GET', '/api/group')).body;
  assert.equal(view.members.length, 6);
  assert.equal(view.members[0].isSelf, true);
  assert.equal(view.members[0].isCreator, true);
  assert.equal(view.members.filter(m => m.isCreator).length, 1);
  const row = view.members.find(m => m.id === bob.id);
  assert.equal(row.battery, 84);
  assert.equal(row.charging, true);
  assert.equal(row.soundMode, 'silent');
  assert.equal(row.screenOn, false);
  assert.equal(row.location.latitude, 37.7815);
  assert.equal(
    JSON.stringify(view).includes(bob.phone),
    false,
    'phones stay private',
  );
});

test('a partial upload keeps the fields it did not send', async () => {
  await bob.call('POST', '/api/me/status', { battery: 80 });
  const row = (await admin.call('GET', '/api/group')).body.members.find(
    m => m.id === bob.id,
  );
  assert.equal(row.battery, 80);
  assert.equal(row.soundMode, 'silent');
  assert.equal(row.location.longitude, -122.4232);
});

test('invalid status values are rejected', async () => {
  const result = await bob.call('POST', '/api/me/status', { battery: 140 });
  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, 'INVALID_REQUEST');
});

test('sharing preferences hide fields from others but not from yourself', async () => {
  const saved = await bob.call('PUT', '/api/me/preferences', {
    shareBattery: false,
    shareSound: false,
    locationMode: 'pause_1h',
  });
  assert.equal(saved.body.user.preferences.locationMode, 'pause_1h');
  assert.ok(saved.body.user.preferences.pauseUntil);

  const seenByAdmin = (await admin.call('GET', '/api/group')).body.members.find(
    m => m.id === bob.id,
  );
  assert.equal(seenByAdmin.battery, null);
  assert.equal(seenByAdmin.charging, null);
  assert.equal(seenByAdmin.soundMode, null);
  assert.equal(seenByAdmin.location, null);
  assert.equal(seenByAdmin.screenOn, false, 'screen state is still shared');

  const own = (await bob.call('GET', '/api/group')).body.members[0];
  assert.equal(own.battery, 80);
  assert.ok(own.location);
});

test('a pause that has run out goes back to sharing', async () => {
  await users.updateOne(
    { _id: new ObjectId(bob.id) },
    { $set: { 'preferences.pauseUntil': new Date(Date.now() - 1000) } },
  );
  const me = (await bob.call('GET', '/api/me')).body;
  assert.equal(me.user.preferences.locationMode, 'share');
  const row = (await admin.call('GET', '/api/group')).body.members.find(
    m => m.id === bob.id,
  );
  assert.ok(row.location);
});

test('the green dot follows the screen state, not the app', async () => {
  const find = async () =>
    (await admin.call('GET', '/api/group')).body.members.find(
      m => m.id === cara.id,
    );

  // Having the app open no longer counts by itself.
  await cara.call('POST', '/api/me/status', { screenOn: false });
  await cara.call('POST', '/api/group/presence', { active: true });
  assert.equal((await find()).active, false);

  await cara.call('POST', '/api/me/status', { screenOn: true });
  assert.equal((await find()).active, true);

  // A phone that stopped reporting drops back to away.
  await users.updateOne(
    { _id: new ObjectId(cara.id) },
    { $set: { lastHeardAt: new Date(Date.now() - 2 * 60 * 1000) } },
  );
  assert.equal((await find()).active, false);

  // Hiding the screen state hides the dot too.
  await cara.call('POST', '/api/me/status', { alive: true });
  assert.equal((await find()).active, true);
  await cara.call('PUT', '/api/me/preferences', { shareScreen: false });
  assert.equal((await find()).active, false);
  await cara.call('PUT', '/api/me/preferences', { shareScreen: true });
  await cara.call('POST', '/api/group/presence', { active: false });
});

test('an alive ping records the report without touching the data', async () => {
  await cara.call('POST', '/api/me/status', {
    battery: 61,
    charging: false,
    soundMode: 'vibrate',
    screenOn: true,
    location: { latitude: 12.9716, longitude: 77.5946, accuracy: 8 },
  });
  const before = await users.findOne({ _id: new ObjectId(cara.id) });
  await new Promise(resolve => setTimeout(resolve, 20));

  const ping = await cara.call('POST', '/api/me/status', { alive: true });
  assert.equal(ping.status, 200, JSON.stringify(ping.body));
  assert.equal(ping.body.changed, false);

  const after = await users.findOne({ _id: new ObjectId(cara.id) });
  assert.deepEqual(after.status, before.status, 'stored data is unchanged');
  assert.ok(after.lastHeardAt > before.lastHeardAt, 'the report time moves on');

  const row = (await admin.call('GET', '/api/group')).body.members.find(
    m => m.id === cara.id,
  );
  assert.equal(row.battery, 61);
  assert.equal(row.soundMode, 'vibrate');
  assert.equal(new Date(row.lastSeenAt).getTime(), after.lastHeardAt.getTime());

  // A change-only upload updates just that field.
  const moved = await cara.call('POST', '/api/me/status', { battery: 60 });
  assert.equal(moved.body.changed, true);
  const updated = await users.findOne({ _id: new ObjectId(cara.id) });
  assert.equal(updated.status.battery, 60);
  assert.equal(updated.status.soundMode, 'vibrate');
  assert.equal(updated.status.location.latitude, 12.9716);
});

test('avatars are served to the group only', async () => {
  const pixel =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const saved = await bob.call('PUT', '/api/me/avatar', {
    contentType: 'image/png',
    base64: pixel,
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const url = saved.body.user.avatarUrl;
  assert.equal((await admin.call('GET', url)).status, 200);
  assert.equal((await gus.call('GET', url)).status, 404);
  await bob.call('DELETE', '/api/me/avatar');
  assert.equal((await admin.call('GET', url)).status, 404);
});

test('a device registers for live pushes, one account per device', async () => {
  const token = `fake-device-token-${run}`;
  const saved = await bob.call('PUT', '/api/me/fcm-token', { token });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(
    (await users.findOne({ _id: new ObjectId(bob.id) })).fcmToken,
    token,
  );

  // Someone else logging in on the same phone takes the token over.
  await cara.call('PUT', '/api/me/fcm-token', { token });
  assert.equal(
    (await users.findOne({ _id: new ObjectId(bob.id) })).fcmToken,
    null,
  );

  // A viewer's heartbeat pushes to the others; Firebase isn't configured in
  // this run, so it succeeds without sending anything.
  const live = await admin.call('POST', '/api/group/presence', {
    active: true,
  });
  assert.equal(live.status, 200, JSON.stringify(live.body));
  assert.equal(live.body.pushed, 0);
});

test('a Huawei phone registers an HMS token and holds one provider at a time', async () => {
  const hmsToken = `hms-device-${run}`;
  const fcmToken = `fcm-device-${run}`;
  const bobId = new ObjectId(bob.id);
  const danId = new ObjectId(dan.id);

  const hms = await bob.call('PUT', '/api/me/fcm-token', {
    token: hmsToken,
    provider: 'hms',
  });
  assert.equal(hms.status, 200, JSON.stringify(hms.body));
  let doc = await users.findOne({ _id: bobId });
  assert.equal(doc.hmsToken, hmsToken);
  assert.equal(doc.fcmToken, null);

  // Older app builds send only { token }; they keep working as FCM.
  const fcm = await bob.call('PUT', '/api/me/fcm-token', { token: fcmToken });
  assert.equal(fcm.status, 200, JSON.stringify(fcm.body));
  doc = await users.findOne({ _id: bobId });
  assert.equal(doc.fcmToken, fcmToken);
  assert.equal(doc.hmsToken, null, 'registering FCM clears the old HMS token');

  const bad = await bob.call('PUT', '/api/me/fcm-token', {
    token: hmsToken,
    provider: 'apns',
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'INVALID_REQUEST');

  // Another account logging in on the same Huawei phone takes its token over.
  await bob.call('PUT', '/api/me/fcm-token', {
    token: hmsToken,
    provider: 'hms',
  });
  await dan.call('PUT', '/api/me/fcm-token', {
    token: hmsToken,
    provider: 'hms',
  });
  assert.equal((await users.findOne({ _id: bobId })).hmsToken, null);
  assert.equal((await users.findOne({ _id: danId })).hmsToken, hmsToken);
  await users.updateOne({ _id: danId }, { $set: { hmsToken: null } });
});

if (logDb) {
  test('a live trigger is logged and shown by GET /log', async () => {
    const row = (
      await logDb.query(
        `SELECT line, responded FROM trigger_logs
          WHERE triggerer_name = 'Admin'
          ORDER BY requested_at DESC, id DESC LIMIT 1`,
      )
    ).rows[0];
    assert.ok(row, 'the trigger is logged');
    assert.equal(row.responded, false);
    assert.match(
      row.line,
      /^\[\d{2}\.\d{2}\.\d{4} : \d{2}\.\d{2}(AM|PM)\] TRIGGERER Admin; STATUS : REACHED \[\]\; RESPONSE : false$/,
    );

    const response = await fetch(`${server.baseUrl}/log`);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes(row.line), `/log shows the line:\n${body}`);

    const json = await fetch(
      `${server.baseUrl}/log?format=json&limit=5`,
    ).then(result => result.json());
    assert.ok(json.count <= 5);
    assert.ok(json.lines.includes(row.line));

    // The log keeps the newest 2000 entries however old, not just 24 hours.
    // /log rebuilds lines from the row columns with the current timezone, so
    // even an old stored `line` comes back stamped in the configured zone.
    const staleLine = `[01.01.2020 : 01.00AM] TRIGGERER Stale; STATUS : REACHED []; RESPONSE : false (${run})`;
    const old = await logDb.query(
      `INSERT INTO trigger_logs (group_id, requested_at, triggerer_name, line)
       VALUES ($1, now() - interval '3 days', 'Old', $2)
       RETURNING id`,
      ['test', staleLine],
    );
    try {
      const all = await fetch(`${server.baseUrl}/log?format=json`).then(
        result => result.json(),
      );
      const oldEntry = all.lines.find(line =>
        line.includes('TRIGGERER Old;'),
      );
      assert.ok(oldEntry, 'entries older than 24 hours are still shown');
      assert.equal(
        all.lines.includes(staleLine),
        false,
        '/log does not reuse the stored line text',
      );
    } finally {
      await logDb.query('DELETE FROM trigger_logs WHERE id = $1', [
        old.rows[0].id,
      ]);
    }
  });

  test('a target status upload marks the trigger responded', async () => {
    const bobId = new ObjectId(bob.id);
    const groupId = (await users.findOne({ _id: bobId })).groupId;
    const inserted = await logDb.query(
      `INSERT INTO trigger_logs
         (group_id, requested_at, triggerer_name, reached, responded, targets, line)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        groupId.toHexString(),
        new Date(),
        'Admin',
        ['Bob'],
        false,
        JSON.stringify([
          {
            userId: bobId.toHexString(),
            name: 'Bob',
            accepted: true,
            messageId: 'projects/test/messages/1',
            errorCode: null,
            respondedAt: null,
          },
        ]),
        '[01.01.2027 : 01.00PM] TRIGGERER Admin; STATUS : REACHED [Bob]; RESPONSE : false',
      ],
    );
    const id = inserted.rows[0].id;
    try {
      const upload = await bob.call('POST', '/api/me/status', { alive: true });
      assert.equal(upload.status, 200, JSON.stringify(upload.body));
      const updated = (
        await logDb.query(
          'SELECT responded, targets, line FROM trigger_logs WHERE id = $1',
          [id],
        )
      ).rows[0];
      assert.equal(updated.responded, true);
      assert.ok(updated.targets[0].respondedAt, 'response time is stored');
      assert.match(updated.line, /RESPONSE : true$/);
      assert.match(updated.line, /TRIGGERER Admin; STATUS : REACHED \[Bob\];/);
    } finally {
      await logDb.query('DELETE FROM trigger_logs WHERE id = $1', [id]);
    }
  });
} else {
  console.log('  skip  trigger log checks (set POSTGRES_URL to run them)');
}

if (mockHuawei) {
  const adminGroupId = async () =>
    (await users.findOne({ _id: new ObjectId(admin.id) })).groupId;

  test('HMS pushes use Huawei Push Kit and reuse the cached OAuth token', async () => {
    const hmsToken = `hms-ok-${run}`;
    const saved = await bob.call('PUT', '/api/me/fcm-token', {
      token: hmsToken,
      provider: 'hms',
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const groupId = await adminGroupId();
    await groups.updateOne({ _id: groupId }, { $set: { lastLivePushAt: null } });

    const authBefore = mockHuawei.state.authCalls;
    const pushStart = mockHuawei.state.pushes.length;
    const live = await admin.call('POST', '/api/group/presence', {
      active: true,
    });
    assert.equal(live.status, 200, JSON.stringify(live.body));
    assert.equal(live.body.pushed, 1);
    assert.equal(mockHuawei.state.authCalls, authBefore + 1);

    const request = mockHuawei.state.pushes
      .slice(pushStart)
      .find(push => push.token === hmsToken);
    assert.ok(request, 'the push went to the HMS token');
    assert.equal(request.appId, 'mock-app-id');
    assert.equal(request.authorization, `Bearer mock-access-${authBefore + 1}`);
    assert.equal(request.responseCode, '80000000');
    assert.deepEqual(JSON.parse(request.data), {
      type: 'STATUS_REQUEST',
      reason: 'live',
    });
    assert.equal(request.urgency, 'HIGH');
    assert.equal(request.ttl, '60s');

    // A second push reuses the OAuth token until it expires.
    await groups.updateOne({ _id: groupId }, { $set: { lastLivePushAt: null } });
    const authAfterFirst = mockHuawei.state.authCalls;
    const secondPushStart = mockHuawei.state.pushes.length;
    const second = await admin.call('POST', '/api/group/presence', {
      active: true,
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.pushed, 1);
    assert.equal(mockHuawei.state.authCalls, authAfterFirst);
    assert.equal(mockHuawei.state.pushes.length, secondPushStart + 1);
    assert.equal(mockHuawei.state.pushes.at(-1).token, hmsToken);

    if (logDb) {
      const row = (
        await logDb.query(
          `SELECT targets FROM trigger_logs
            WHERE triggerer_name = 'Admin'
            ORDER BY requested_at DESC, id DESC LIMIT 1`,
        )
      ).rows[0];
      const target = row.targets.find(
        item => item.name === 'Bob' && item.provider === 'hms',
      );
      assert.ok(target, 'trigger log records the HMS target');
      assert.equal(target.accepted, true);
      assert.equal(target.errorCode, null);
      assert.ok(target.messageId, 'Huawei request id is stored');
    }
  });

  test('an expired Huawei OAuth token is refreshed and the push retried once', async () => {
    const hmsToken = `hms-retry-${run}`;
    await bob.call('PUT', '/api/me/fcm-token', {
      token: hmsToken,
      provider: 'hms',
    });
    await groups.updateOne(
      { _id: await adminGroupId() },
      { $set: { lastLivePushAt: null } },
    );

    const authBefore = mockHuawei.state.authCalls;
    const pushStart = mockHuawei.state.pushes.length;
    mockHuawei.state.forceExpiredOnce = true;
    const live = await admin.call('POST', '/api/group/presence', {
      active: true,
    });
    assert.equal(live.status, 200, JSON.stringify(live.body));
    assert.equal(live.body.pushed, 1);

    const attempts = mockHuawei.state.pushes
      .slice(pushStart)
      .filter(push => push.token === hmsToken);
    assert.equal(attempts.length, 2);
    assert.deepEqual(
      attempts.map(attempt => attempt.responseCode),
      ['80200003', '80000000'],
    );
    assert.equal(mockHuawei.state.authCalls, authBefore + 1);
    assert.equal(
      attempts[1].authorization,
      `Bearer mock-access-${authBefore + 1}`,
    );
  });

  test('an HMS token Huawei rejects as invalid is cleared', async () => {
    const deadToken = `dead-hms-${run}`;
    await bob.call('PUT', '/api/me/fcm-token', {
      token: deadToken,
      provider: 'hms',
    });
    await groups.updateOne(
      { _id: await adminGroupId() },
      { $set: { lastLivePushAt: null } },
    );

    const live = await admin.call('POST', '/api/group/presence', {
      active: true,
    });
    assert.equal(live.status, 200, JSON.stringify(live.body));
    assert.equal(live.body.pushed, 0);
    assert.equal(
      (await users.findOne({ _id: new ObjectId(bob.id) })).hmsToken,
      null,
      'the invalid HMS token is removed',
    );

    if (logDb) {
      const row = (
        await logDb.query(
          `SELECT targets FROM trigger_logs
            WHERE triggerer_name = 'Admin'
            ORDER BY requested_at DESC, id DESC LIMIT 1`,
        )
      ).rows[0];
      const target = row.targets.find(
        item => item.name === 'Bob' && item.provider === 'hms',
      );
      assert.ok(target);
      assert.equal(target.accepted, false);
      assert.equal(target.errorCode, '80300007');
    }
  });
}

test('only the creator can remove a member', async () => {
  const byMember = await bob.call('DELETE', `/api/group/members/${cara.id}`);
  assert.equal(byMember.status, 403);
  assert.equal(byMember.body.error.code, 'NOT_GROUP_CREATOR');

  const byCreator = await admin.call('DELETE', `/api/group/members/${dan.id}`);
  assert.equal(byCreator.status, 200, JSON.stringify(byCreator.body));
  assert.equal(byCreator.body.group.memberCount, 5);
  assert.equal(
    byCreator.body.members.some(m => m.id === dan.id),
    false,
  );

  const removed = (await dan.call('GET', '/api/group')).body;
  assert.equal(removed.group, null);
  assert.equal(removed.canInvite, true, 'a removed member is free again');
});

test('the creator cannot remove themselves or a non-member', async () => {
  const self = await admin.call('DELETE', `/api/group/members/${admin.id}`);
  assert.equal(self.status, 400);
  const gone = await admin.call('DELETE', `/api/group/members/${dan.id}`);
  assert.equal(gone.status, 404);
  const outsider = await admin.call('DELETE', `/api/group/members/${gus.id}`);
  assert.equal(outsider.status, 404);
});

test('a member can leave and then join again', async () => {
  const left = await eve.call('POST', '/api/group/leave');
  assert.equal(left.status, 200, JSON.stringify(left.body));
  assert.equal(left.body.group, null);
  assert.equal(
    (await admin.call('GET', '/api/group')).body.group.memberCount,
    4,
  );

  const again = await eve.call('POST', '/api/group/leave');
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, 'NOT_IN_GROUP');

  const fresh = (await admin.call('POST', '/api/group/invite')).body.code;
  const back = await eve.call('POST', '/api/group/join', { code: fresh });
  assert.equal(back.status, 200);
  assert.equal(back.body.group.memberCount, 5);
});

test('the group ends for everyone when its creator leaves', async () => {
  const group = await groups.findOne({ creatorId: new ObjectId(gus.id) });
  assert.equal(group.memberIds.length, 6);
  const left = await gus.call('POST', '/api/group/leave');
  assert.equal(left.status, 200, JSON.stringify(left.body));
  assert.equal(await groups.countDocuments({ _id: group._id }), 0);
  assert.equal(await users.countDocuments({ groupId: group._id }), 0);
});

test('logout ends the session', async () => {
  const token = cara.token;
  assert.equal((await cara.call('POST', '/api/auth/logout')).status, 200);
  assert.equal(
    (await cara.call('GET', '/api/me', undefined, token)).status,
    401,
  );
});

if (!process.env.SMOKE_BASE_URL) {
  test('without Huawei credentials an HMS target is skipped as HMS_NOT_CONFIGURED', async () => {
    // Boot a second server without Huawei credentials; it runs after the
    // main server is stopped because both share this folder's Next build.
    await server.stop();
    const second = await startLocalServer({
      port: 3200,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        FIREBASE_SERVICE_ACCOUNT: '',
        HUAWEI_APP_ID: '',
        HUAWEI_APP_SECRET: '',
        HUAWEI_AUTH_URL: '',
        HUAWEI_PUSH_URL: '',
      },
    });
    const secondMongo = new MongoClient(second.mongoUri);
    try {
      await waitUntilReady(second.baseUrl);
      await secondMongo.connect();
      const secondUsers = secondMongo
        .db(DEV_ENV.MONGODB_DB)
        .collection('users');
      const call = async (method, path, body, token) => {
        const response = await fetch(second.baseUrl + path, {
          method,
          headers: {
            'content-type': 'application/json',
            ...(token && { authorization: `Bearer ${token}` }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return {
          status: response.status,
          body: response.headers
            .get('content-type')
            ?.includes('application/json')
            ? await response.json()
            : null,
        };
      };
      const login = async (phone, name) => {
        const result = await call('POST', '/api/auth/login', {
          phone,
          otp: OTP,
        });
        assert.equal(result.status, 200, JSON.stringify(result.body));
        await call('PATCH', '/api/me', { name }, result.body.token);
        return result.body.token;
      };
      const triggererName = `NoHmsA${run}`;
      const tokenA = await login(`+1555${run}90`, triggererName);
      const tokenB = await login(`+1555${run}91`, `NoHmsB${run}`);
      const invite = await call('POST', '/api/group/invite', undefined, tokenA);
      assert.equal(invite.status, 200, JSON.stringify(invite.body));
      const joined = await call(
        'POST',
        '/api/group/join',
        { code: invite.body.code },
        tokenB,
      );
      assert.equal(joined.status, 200, JSON.stringify(joined.body));

      const hmsToken = `no-creds-hms-${run}`;
      const registered = await call(
        'PUT',
        '/api/me/fcm-token',
        { token: hmsToken, provider: 'hms' },
        tokenB,
      );
      assert.equal(registered.status, 200);
      const trigger = await call(
        'POST',
        '/api/group/presence',
        { active: true },
        tokenA,
      );
      assert.equal(trigger.status, 200, JSON.stringify(trigger.body));
      assert.equal(trigger.body.pushed, 0);

      const userB = await secondUsers.findOne({ name: `NoHmsB${run}` });
      assert.equal(
        userB.hmsToken,
        hmsToken,
        'the token is kept for when Huawei credentials are added',
      );
      if (logDb) {
        const row = (
          await logDb.query(
            `SELECT targets FROM trigger_logs
              WHERE triggerer_name = $1
              ORDER BY requested_at DESC, id DESC LIMIT 1`,
            [triggererName],
          )
        ).rows[0];
        assert.ok(row, 'the trigger is logged');
        const target = row.targets.find(item => item.provider === 'hms');
        assert.ok(target, 'the trigger log records the HMS target');
        assert.equal(target.accepted, false);
        assert.equal(target.errorCode, 'HMS_NOT_CONFIGURED');
        assert.equal(target.messageId, null);
      }
    } finally {
      await secondMongo.close();
      await second.stop();
    }
  });
}

let failed = 0;
try {
  await waitUntilReady(server.baseUrl);
  for (const { name, run } of tests) {
    try {
      await run();
      console.log(`  ok    ${name}`);
    } catch (error) {
      failed++;
      console.log(`  FAIL  ${name}\n        ${error.message}`);
    }
  }
} finally {
  await mongo.close();
  if (logDb) {
    await logDb.end();
  }
  await server.stop();
  await mockHuawei?.close();
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
