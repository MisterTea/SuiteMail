import { signJwt } from './google.js';

const fcmAssertionAlgorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
const apnsAssertionAlgorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
const fcmScope = 'https://www.googleapis.com/auth/firebase.messaging';
let fcmCredential;
let apnsCredential;

export function providerReady(env, platform) {
  return platform === 'android' ? Boolean(env.FCM_SERVICE_ACCOUNT)
    : Boolean(env.APNS_TEAM_ID && env.APNS_KEY_ID && env.APNS_PRIVATE_KEY);
}

async function fcmToken(env) {
  if (fcmCredential?.until > Date.now()) return fcmCredential.token;
  const account = JSON.parse(env.FCM_SERVICE_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const endpoint = 'https://oauth2.googleapis.com/token';
  const assertion = await signJwt({ alg: 'RS256', typ: 'JWT', kid: account.private_key_id }, {
    iss: account.client_email, aud: endpoint, scope: fcmScope, iat: now, exp: now + 3600,
  }, account.private_key, fcmAssertionAlgorithm);
  const response = await fetch(endpoint, { method: 'POST', body: new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion,
  }) });
  if (!response.ok) throw new Error('FCM token exchange failed');
  const { access_token: token, expires_in: expires } = await response.json();
  fcmCredential = { token, until: Date.now() + (expires - 60) * 1000 };
  return token;
}

async function apnsToken(env) {
  if (apnsCredential?.until > Date.now()) return apnsCredential.token;
  const token = await signJwt({ alg: 'ES256', kid: env.APNS_KEY_ID }, {
    iss: env.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000),
  }, env.APNS_PRIVATE_KEY, apnsAssertionAlgorithm);
  apnsCredential = { token, until: Date.now() + 45 * 60 * 1000 };
  return token;
}

export async function wakeDevice(env, registration) {
  const { platform, device_token: token } = registration;
  if (!providerReady(env, platform)) return 'retry';
  if (platform === 'android') {
    const response = await fetch(`https://fcm.googleapis.com/v1/projects/${env.FCM_PROJECT}/messages:send`, {
      method: 'POST', headers: { Authorization: `Bearer ${await fcmToken(env)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: {
        token, data: { kind: 'gmail_changed' },
        android: { priority: 'NORMAL', collapse_key: 'gmail-sync', ttl: '900s' },
      } }),
    });
    if (response.ok) { await response.body?.cancel(); return 'sent'; }
    const error = await response.json().catch(() => ({}));
    return error.error?.details?.some(detail => detail.errorCode === 'UNREGISTERED') ? 'unregistered' : 'retry';
  }
  const host = platform === 'ios-sandbox' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
  const response = await fetch(`https://${host}/3/device/${token}`, {
    method: 'POST', headers: {
      Authorization: `bearer ${await apnsToken(env)}`, 'Content-Type': 'application/json',
      'apns-topic': env.APNS_TOPIC, 'apns-push-type': 'background', 'apns-priority': '5',
      'apns-collapse-id': 'gmail-sync', 'apns-expiration': String(Math.floor(Date.now() / 1000) + 900),
    },
    body: JSON.stringify({ aps: { 'content-available': 1 }, kind: 'gmail_changed' }),
  });
  await response.body?.cancel();
  return response.ok ? 'sent' : response.status === 410 ? 'unregistered' : 'retry';
}
