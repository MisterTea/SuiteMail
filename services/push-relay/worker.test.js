import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { encode, signJwt } from './google.js';
import relay from './worker.js';
import { wakeDevice } from './push.js';

const rsa = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };
const pair = await crypto.subtle.generateKey(rsa, true, ['sign', 'verify']);
const p8 = encode(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey)));
const jwk = { ...await crypto.subtle.exportKey('jwk', pair.publicKey), kid: 'test' };
const email = 'example@gmail.com';
const token = 'FCM_token_for_test_installation_123';
const registrationKey = 'R'.repeat(43);

function createDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./migrations/0001_registrations.sql', import.meta.url), 'utf8'));
  return {
    raw: db,
    prepare(sql) {
      return { bind: (...parameters) => ({
        first: () => db.prepare(sql).get(...parameters),
        all: () => ({ results: db.prepare(sql).all(...parameters) }),
        run: () => ({ meta: { changes: db.prepare(sql).run(...parameters).changes } }),
      }) };
    },
  };
}

function request(path, method, payload, authorization) {
  return new Request('https://relay.example' + path, {
    method,
    headers: { Origin: 'capacitor://localhost', 'Content-Type': 'application/json', ...(authorization && { Authorization: authorization }) },
    body: payload && JSON.stringify(payload),
  });
}

async function jwt(email, aud) {
  return signJwt({ alg: 'RS256', kid: 'test' }, {
    iss: 'https://accounts.google.com', aud, email, email_verified: true, exp: Date.now() / 1000 + 60,
  }, p8, rsa);
}

test('verifies mailbox ownership, queues private wake-ups, retries, and removes registrations', async context => {
  const DB = createDb();
  context.after(() => DB.raw.close());
  const queued = [];
  const sends = [];
  let rejectPush = true;
  let googleScope = 'https://www.googleapis.com/auth/userinfo.email';
  const env = {
    DB, RELAY_ENABLED: 'true', GOOGLE_CLIENT_IDS: 'test-client', MAILBOX_HMAC_KEY: 'test-hmac-only',
    GOOGLE_ANDROID_PUSH_CLIENT_ID: 'android-push-client',
    PUBSUB_SERVICE_ACCOUNT: 'push@example.invalid', PUBSUB_AUDIENCE: 'https://relay.example/v1/pubsub',
    PUBSUB_SUBSCRIPTION: 'projects/test/subscriptions/push', FCM_PROJECT: 'test',
    FCM_SERVICE_ACCOUNT: JSON.stringify({ client_email: 'fcm@example.invalid', private_key_id: 'test', private_key: p8 }),
    REGISTER_LIMITER: { limit: async () => ({ success: true }) }, MAILBOX_CHANGES: { send: value => queued.push(value) },
  };
  context.mock.method(globalThis, 'fetch', async (url, init) => {
    switch (url) {
      case 'https://www.googleapis.com/oauth2/v3/certs': return Response.json({ keys: [jwk] });
      case 'https://oauth2.googleapis.com/tokeninfo': return Response.json({ aud: 'test-client', scope: googleScope });
      case 'https://www.googleapis.com/oauth2/v2/userinfo': return Response.json({ email, verified_email: true });
      case 'https://oauth2.googleapis.com/token': return Response.json({ access_token: 'fcm-service-auth', expires_in: 3600 });
      case 'https://fcm.googleapis.com/v1/projects/test/messages:send':
        sends.push(JSON.parse(init.body));
        return Response.json({}, { status: rejectPush ? 503 : 200 });
      default: throw new Error('Unexpected network request');
    }
  });
  const registration = { email, token, platform: 'android', identityKind: 'id-token', key: registrationKey };
  assert.equal((await relay.fetch(request('/v1/registrations', 'POST', registration, `Bearer ${await jwt('other@gmail.com', 'android-push-client')}`), env)).status, 403);
  assert.equal((await relay.fetch(request('/v1/registrations', 'POST', registration, `Bearer ${await jwt(email, 'test-client')}`), env)).status, 403);
  googleScope += ' https://www.googleapis.com/auth/gmail.modify';
  assert.equal((await relay.fetch(request('/v1/registrations', 'POST', { ...registration, identityKind: 'email-token' }, 'Bearer gmail-token'), env)).status, 403);
  googleScope = 'https://www.googleapis.com/auth/userinfo.email';
  assert.equal((await relay.fetch(request('/v1/registrations', 'POST', { ...registration, identityKind: 'email-token' }, 'Bearer identity-token'), env)).status, 204);
  assert.equal((await relay.fetch(request('/v1/registrations', 'POST', registration, `Bearer ${await jwt(email, 'android-push-client')}`), env)).status, 204);
  const row = DB.raw.prepare('SELECT * FROM registrations').get();
  assert.notEqual(row.mailbox_key, email);
  assert.notEqual(row.key_hash, registrationKey);
  assert.equal(row.device_token, token);

  const secondEmail = 'other@gmail.com';
  const secondToken = 'FCM_token_for_second_installation_456';
  const secondKey = 'S'.repeat(43);
  const secondRegistration = { ...registration, email: secondEmail, token: secondToken, key: secondKey };
  const secondProof = await jwt(secondEmail, 'android-push-client');
  assert.equal((await relay.fetch(request('/v1/registrations', 'POST', secondRegistration, `Bearer ${secondProof}`), env)).status, 204);

  const envelope = { subscription: env.PUBSUB_SUBSCRIPTION, message: { data: btoa(JSON.stringify({ emailAddress: email, historyId: '42' })) } };
  assert.equal((await relay.fetch(request('/v1/pubsub', 'POST', envelope), env)).status, 403);
  assert.equal((await relay.fetch(request('/v1/pubsub', 'POST', envelope, `Bearer ${await jwt(env.PUBSUB_SERVICE_ACCOUNT, env.PUBSUB_AUDIENCE)}`), env)).status, 204);
  assert.deepEqual(queued, [{ mailbox: row.mailbox_key, historyId: '42' }]);
  const numericHistoryId = '18446744073709551615';
  const numericEnvelope = { subscription: env.PUBSUB_SUBSCRIPTION,
    message: { data: btoa(`{"emailAddress":${JSON.stringify(email)},"historyId":${numericHistoryId}}`) } };
  assert.equal((await relay.fetch(request('/v1/pubsub', 'POST', numericEnvelope,
    `Bearer ${await jwt(env.PUBSUB_SERVICE_ACCOUNT, env.PUBSUB_AUDIENCE)}`), env)).status, 204);
  assert.deepEqual(queued[1], { mailbox: row.mailbox_key, historyId: numericHistoryId });
  let retried = 0;
  let acked = 0;
  const batch = { messages: [{ body: queued[0], retry: () => retried++, ack: () => acked++ }] };
  await relay.queue(batch, env);
  assert.equal(retried, 1);
  assert.equal(acked, 0);
  rejectPush = false;
  await relay.queue(batch, env);
  await relay.queue(batch, env);
  assert.equal(acked, 2);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0].message.data, { kind: 'gmail_changed' });
  assert.deepEqual(sends.map(send => send.message.token), [token, token]);

  const secondEnvelope = { ...envelope, message: { data: btoa(JSON.stringify({ emailAddress: secondEmail, historyId: '42' })) } };
  const pubsubProof = await jwt(env.PUBSUB_SERVICE_ACCOUNT, env.PUBSUB_AUDIENCE);
  assert.equal((await relay.fetch(request('/v1/pubsub', 'POST', secondEnvelope, `Bearer ${pubsubProof}`), env)).status, 204);
  await relay.queue({ messages: [{ body: queued.at(-1), retry: () => assert.fail('Second mailbox push failed'), ack: () => {} }] }, env);
  assert.deepEqual(sends.map(send => send.message.token), [token, token, secondToken]);

  const newToken = 'new_FCM_token_for_test_installation_ABC';
  const renewal = await relay.fetch(request('/v1/registrations', 'PUT', { token: newToken }, `Registration ${registrationKey}`), env);
  assert.equal(renewal.status, 204);
  assert.equal(renewal.headers.get('Access-Control-Allow-Origin'), 'capacitor://localhost');
  assert.equal(DB.raw.prepare('SELECT device_token FROM registrations WHERE mailbox_key = ?').get(row.mailbox_key).device_token, newToken);
  assert.equal((await relay.fetch(request('/v1/registrations', 'DELETE', null, `Registration ${registrationKey}`), env)).status, 204);
  assert.deepEqual(DB.raw.prepare('SELECT device_token FROM registrations').all().map(record => record.device_token), [secondToken]);
});

test('sends an APNs background-only payload using the app topic and sandbox endpoint', async context => {
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
  const apnsKeys = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  const key = encode(new Uint8Array(await crypto.subtle.exportKey('pkcs8', apnsKeys.privateKey)));
  const deviceToken = 'a3'.repeat(32);
  context.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, `https://api.sandbox.push.apple.com/3/device/${deviceToken}`);
    assert.equal(request.headers['apns-topic'], 'com.suitemail.app');
    assert.equal(request.headers['apns-push-type'], 'background');
    assert.equal(request.headers['apns-priority'], '5');
    assert.deepEqual(JSON.parse(request.body), { aps: { 'content-available': 1 }, kind: 'gmail_changed' });
    const [header, claim, signature] = request.headers.Authorization.slice('bearer '.length).split('.');
    assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'ES256', kid: 'key' });
    assert.equal(JSON.parse(Buffer.from(claim, 'base64url')).iss, 'team');
    assert.equal(await crypto.subtle.verify(algorithm, apnsKeys.publicKey, Buffer.from(signature, 'base64url'), Buffer.from(`${header}.${claim}`)), true);
    return new Response(null, { status: 200 });
  });
  const env = { APNS_PRIVATE_KEY: key, APNS_KEY_ID: 'key', APNS_TEAM_ID: 'team', APNS_TOPIC: 'com.suitemail.app' };
  assert.equal(await wakeDevice(env, { platform: 'ios-sandbox', device_token: deviceToken }), 'sent');
});
