import { encode, googleClaims, identifyGoogleMailbox, mailboxAddress } from './google.js';
import { providerReady, wakeDevice } from './push.js';

const origins = new Set(['https://localhost', 'capacitor://localhost']);
const platformNames = ['android', 'ios', 'ios-sandbox'];
const leaseMs = 30 * 24 * 60 * 60 * 1000;
const maxRegistrations = 20;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const historyIdPattern = /^[0-9]{1,30}$/;
const registrationKeyPattern = /^[A-Za-z0-9_-]{43}$/;
let mailboxHmacKey;

function json(value, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}

function empty(status = 204) { return new Response(null, { status }); }

function ready(env) { return env.RELAY_ENABLED === 'true' && Boolean(env.MAILBOX_HMAC_KEY && env.GOOGLE_CLIENT_IDS); }

async function body(request, maxSize) {
  if (!request.body || Number(request.headers.get('Content-Length')) > maxSize) return null;
  const stream = request.body.getReader();
  const textDecoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let value = '';
  try {
    for (;;) {
      const chunk = await stream.read();
      if (chunk.done) return JSON.parse(value + textDecoder.decode());
      bytes += chunk.value.length;
      if (bytes > maxSize) { await stream.cancel(); return null; }
      value += textDecoder.decode(chunk.value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    stream.releaseLock();
  }
}

async function mailboxKey(env, email) {
  mailboxHmacKey ??= await crypto.subtle.importKey('raw', encoder.encode(env.MAILBOX_HMAC_KEY),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return encode(new Uint8Array(await crypto.subtle.sign('HMAC', mailboxHmacKey, encoder.encode(email))));
}

async function hashKey(key) {
  return encode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(key))));
}

function validDeviceToken(platform, token) {
  return typeof token === 'string' && (platform === 'android' ? /^[A-Za-z0-9:_-]{24,4096}$/.test(token)
    : /^(?:[a-f0-9]{2}){16,256}$/i.test(token));
}

async function register(request, env) {
  const { success } = await env.REGISTER_LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') ?? 'unknown' });
  if (!success) return empty(429);
  const payload = await body(request, 6500);
  const { platform, token, key, identityKind, email } = payload ?? {};
  if (!platformNames.includes(platform) || !validDeviceToken(platform, token) || typeof key !== 'string'
      || !registrationKeyPattern.test(key) || !mailboxAddress(email)) return empty(400);
  if (!ready(env) || !providerReady(env, platform)) return empty(503);
  const proof = request.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
  const audiences = platform === 'android' && identityKind === 'id-token'
    ? [env.GOOGLE_ANDROID_PUSH_CLIENT_ID].filter(Boolean)
    : env.GOOGLE_CLIENT_IDS.trim().split(/\s+/);
  const verified = await identifyGoogleMailbox(proof, identityKind, audiences);
  if (!verified || verified !== mailboxAddress(email)) return empty(403);
  const keyHash = await hashKey(key);
  const mailbox = await mailboxKey(env, verified);
  const timestamp = Date.now();
  const result = await env.DB.prepare(`
    INSERT INTO registrations (key_hash, mailbox_key, platform, device_token, expires_at)
    SELECT ?, ?, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM registrations WHERE mailbox_key=? AND expires_at>? AND key_hash<>?) < ?
    ON CONFLICT(key_hash) DO UPDATE SET
      device_token=excluded.device_token, expires_at=excluded.expires_at,
      last_history_id=CASE WHEN registrations.device_token=excluded.device_token THEN registrations.last_history_id ELSE '0' END
    WHERE registrations.mailbox_key=excluded.mailbox_key AND registrations.platform=excluded.platform
  `).bind(keyHash, mailbox, platform, token, timestamp + leaseMs, mailbox, timestamp, keyHash, maxRegistrations).run();
  return result.meta.changes ? empty() : empty(409);
}

async function updateRegistration(request, env) {
  const key = request.headers.get('Authorization')?.match(/^Registration ([A-Za-z0-9_-]{43})$/)?.[1];
  if (!key) return empty(401);
  const hash = await hashKey(key);
  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM registrations WHERE key_hash=?').bind(hash).run();
    return empty();
  }
  if (!ready(env)) return empty(503);
  const timestamp = Date.now();
  const existing = await env.DB.prepare('SELECT platform FROM registrations WHERE key_hash=? AND expires_at>?')
    .bind(hash, timestamp).first();
  if (!existing) return empty(404);
  const payload = await body(request, 4500);
  if (!validDeviceToken(existing.platform, payload?.token)) return empty(400);
  const result = await env.DB.prepare(`UPDATE registrations SET expires_at=?, device_token=?,
    last_history_id=CASE WHEN device_token=? THEN last_history_id ELSE '0' END WHERE key_hash=? AND expires_at>?`)
    .bind(timestamp + leaseMs, payload.token, payload.token, hash, timestamp).run();
  return result.meta.changes ? empty() : empty(404);
}

async function acceptMailboxChange(request, env) {
  if (!ready(env)) return empty(503);
  const jwt = request.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
  const claims = await googleClaims(jwt, [env.PUBSUB_AUDIENCE]);
  if (!claims || claims.email !== env.PUBSUB_SERVICE_ACCOUNT || claims.email_verified !== true) return empty(403);
  const payload = await body(request, 20000);
  if (payload?.subscription !== env.PUBSUB_SUBSCRIPTION || typeof payload?.message?.data !== 'string') return empty();
  let event;
  try {
    const encoded = payload.message.data.replaceAll('-', '+').replaceAll('_', '/');
    // Gmail can send a JSON number. Keep its original digits for 64-bit history IDs.
    event = JSON.parse(decoder.decode(Uint8Array.from(atob(encoded), char => char.charCodeAt(0))),
      (key, value, context) => key === 'historyId' && typeof value === 'number' ? context.source : value);
  } catch {
    return empty();
  }
  const email = mailboxAddress(event?.emailAddress);
  const historyId = event?.historyId;
  if (!email || typeof historyId !== 'string' || !historyIdPattern.test(historyId)) return empty();
  await env.MAILBOX_CHANGES.send({ mailbox: await mailboxKey(env, email), historyId });
  return empty();
}

async function fanOut(env, { mailbox, historyId }) {
  const { results } = await env.DB.prepare(
    'SELECT key_hash, platform, device_token, last_history_id FROM registrations WHERE mailbox_key=? AND expires_at>?',
  ).bind(mailbox, Date.now()).all();
  const recipients = results.filter(device => BigInt(device.last_history_id) < BigInt(historyId));
  // Cloudflare limits simultaneous outbound connections per invocation.
  let failed = false;
  for (let index = 0; index < recipients.length; index += 4) {
    const group = recipients.slice(index, index + 4);
    const outcome = await Promise.allSettled(group.map(async device => {
      const status = await wakeDevice(env, device);
      if (status === 'retry') throw new Error('Push unavailable');
      if (status === 'unregistered') {
        await env.DB.prepare('DELETE FROM registrations WHERE key_hash=? AND device_token=?')
          .bind(device.key_hash, device.device_token).run();
        return;
      }
      await env.DB.prepare(`
        UPDATE registrations SET last_history_id=? WHERE key_hash=? AND device_token=?
        AND (length(last_history_id) < length(?) OR (length(last_history_id)=length(?) AND last_history_id < ?))
      `).bind(historyId, device.key_hash, device.device_token, historyId, historyId, historyId).run();
    }));
    failed ||= outcome.some(result => result.status === 'rejected');
  }
  return !failed;
}

async function route(request, env) {
  const path = new URL(request.url).pathname;
  if (path === '/v1/status' && request.method === 'GET') {
    return json({ topic: env.GMAIL_TOPIC, platforms: platformNames.filter(platform => ready(env) && providerReady(env, platform)) });
  }
  if (path === '/v1/pubsub' && request.method === 'POST') return acceptMailboxChange(request, env);
  if (path === '/v1/registrations') {
    if (request.method === 'POST') return register(request, env);
    if (request.method === 'PUT' || request.method === 'DELETE') return updateRegistration(request, env);
  }
  return empty(404);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const webview = origins.has(origin);
    const response = request.method === 'OPTIONS' ? empty(webview ? 204 : 403) : await route(request, env).catch(() => empty(503));
    if (webview) {
      response.headers.set('Access-Control-Allow-Origin', origin);
      response.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      response.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      response.headers.set('Vary', 'Origin');
    }
    response.headers.set('Cache-Control', 'no-store');
    return response;
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      if (await fanOut(env, message.body).catch(() => false)) message.ack();
      else message.retry();
    }
  },
  async scheduled(_controller, env) {
    await env.DB.prepare('DELETE FROM registrations WHERE expires_at<=?').bind(Date.now()).run();
  },
};
