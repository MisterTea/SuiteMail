const encoder = new TextEncoder();
const decoder = new TextDecoder();
const googleIssuers = new Set(['https://accounts.google.com', 'accounts.google.com']);
const identityScopes = new Set(['openid', 'email', 'https://www.googleapis.com/auth/userinfo.email']);
let certificates;

function decode(value) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
}

export function encode(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function mailboxAddress(value) {
  if (typeof value !== 'string' || value.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(value)) return null;
  return value.toLowerCase();
}

function verifiedMailbox(value, verified, hostedDomain) {
  const email = mailboxAddress(value);
  return verified === true && email && (email.endsWith('@gmail.com') || (typeof hostedDomain === 'string' && hostedDomain))
    ? email : null;
}

export async function googleClaims(token, audiences) {
  if (!token || token.length > 8192) return null;
  try {
    const chunks = token.split('.');
    if (chunks.length !== 3) return null;
    const [header, payload, signature] = chunks;
    const { alg, kid } = JSON.parse(decoder.decode(decode(header)));
    const claims = JSON.parse(decoder.decode(decode(payload)));
    if (alg !== 'RS256' || typeof kid !== 'string' || !googleIssuers.has(claims.iss)
        || !audiences.includes(claims.aud) || typeof claims.exp !== 'number' || claims.exp <= Date.now() / 1000) return null;
    if (!certificates || Date.now() >= certificates.expires) {
      const response = await fetch('https://www.googleapis.com/oauth2/v3/certs');
      if (!response.ok) throw new Error('Google key lookup failed');
      const { keys } = await response.json();
      const seconds = Number(response.headers.get('cache-control')?.match(/max-age=(\d+)/)?.[1] ?? 300);
      certificates = { keys, expires: Date.now() + seconds * 1000 };
    }
    const jwk = certificates.keys.find(key => key.kid === kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decode(signature), encoder.encode(`${header}.${payload}`)) ? claims : null;
  } catch {
    return null;
  }
}

export async function identifyGoogleMailbox(token, kind, audiences) {
  if (kind === 'id-token') {
    const claims = await googleClaims(token, audiences);
    return verifiedMailbox(claims?.email, claims?.email_verified, claims?.hd);
  }
  if (kind !== 'email-token' || !token || token.length > 4096) return null;
  const headers = { Authorization: `Bearer ${token}` };
  // Android obtains a separate OAuth token restricted to userinfo.email. Never accept Gmail scopes here.
  const info = await fetch('https://oauth2.googleapis.com/tokeninfo', { method: 'POST', headers });
  if (!info.ok) return null;
  const { aud, scope } = await info.json();
  if (!audiences.includes(aud) || typeof scope !== 'string' || !scope.split(/\s+/).every(item => identityScopes.has(item))) return null;
  const user = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers });
  if (!user.ok) return null;
  const { email, verified_email: verified, hd } = await user.json();
  return verifiedMailbox(email, verified, hd);
}

export async function signJwt(header, claims, privateKey, algorithm) {
  const bytes = decode(privateKey.replace(/-----[^-]+-----|\s/g, ''));
  const key = await crypto.subtle.importKey('pkcs8', bytes, algorithm, false, ['sign']);
  const data = `${encode(encoder.encode(JSON.stringify(header)))}.${encode(encoder.encode(JSON.stringify(claims)))}`;
  const signature = await crypto.subtle.sign(algorithm, key, encoder.encode(data));
  return `${data}.${encode(new Uint8Array(signature))}`;
}
