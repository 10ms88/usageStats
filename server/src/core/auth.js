// Вход родителя: пароль из PARENT_PASSWORD, сессия — подписанный HMAC-SHA256 токен в HttpOnly cookie.
// Взято из проекта costs (src/core/auth.js), оставлена одна роль «parent».

export const SESSION_COOKIE = 'session';
const TTL_SECONDS = 60 * 60 * 24 * 30; // 30 дней
const enc = new TextEncoder();

function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

/** Сравнение строк за постоянное время: сравниваем SHA-256 хэши одинаковой длины. */
export async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function requireSecret(config) {
  if (!config.SESSION_SECRET || config.SESSION_SECRET.length < 16) {
    throw new Error('SESSION_SECRET не задан или короче 16 символов');
  }
  return config.SESSION_SECRET;
}

export async function checkPassword(config, password) {
  if (typeof password !== 'string' || !password || !config.PARENT_PASSWORD) return false;
  return safeEqual(password, config.PARENT_PASSWORD);
}

export async function createSessionCookie(config) {
  const payload = b64url(enc.encode(JSON.stringify({ role: 'parent', exp: Math.floor(Date.now() / 1000) + TTL_SECONDS })));
  const key = await hmacKey(requireSecret(config));
  const sig = b64url(await crypto.subtle.sign('HMAC', key, enc.encode(payload)));
  return `${SESSION_COOKIE}=${payload}.${sig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${TTL_SECONDS}`;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/** true, если в запросе действующая cookie родителя. */
export async function isParent(request, config) {
  const header = request.headers.get('Cookie') || '';
  const match = header.split(/;\s*/).find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (!match) return false;
  const [payload, sig] = match.slice(SESSION_COOKIE.length + 1).split('.');
  if (!payload || !sig) return false;
  try {
    const key = await hmacKey(requireSecret(config));
    if (!(await crypto.subtle.verify('HMAC', key, fromB64url(sig), enc.encode(payload)))) return false;
    const data = JSON.parse(new TextDecoder().decode(fromB64url(payload)));
    return data.role === 'parent' && data.exp >= Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}
