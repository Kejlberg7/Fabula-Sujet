import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const seconds = 12 * 60 * 60;
export const cloudKey = (value: string | undefined) => value && /^[a-f0-9]{64}$/u.test(value) ? value : undefined;

export function equals(a: string, b: string) {
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function sign(key: string, expiry: string) {
  return createHmac('sha256', key).update(`fabula-owner-session-v1:${expiry}`).digest('base64url');
}

export function sessionCookie(origin: URL, key: string, now = Date.now()) {
  const expiration = String(Math.floor(now / 1000) + seconds);
  return `${cookieName(origin)}=${expiration}.${sign(key, expiration)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}`
    + (origin.protocol === 'https:' ? '; Secure' : '');
}

const cookieName = (origin: URL) => origin.protocol === 'https:' ? '__Host-fabula_owner' : 'fabula_owner';

export function signedIn(request: Request, origin: URL, key: string) {
  const prefix = `${cookieName(origin)}=`;
  const token = request.headers.get('cookie')?.split('; ').find((part) => part.startsWith(prefix))?.slice(prefix.length);
  const [expires, signature] = token?.split('.') ?? [];
  if (!expires || !signature || !/^\d{10}$/u.test(expires) || Number(expires) <= Date.now() / 1000) return false;
  return equals(signature, sign(key, expires));
}

export function configuredOrigin(value: string) {
  const origin = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
  if (!(origin.protocol === 'https:' || loopback && origin.protocol === 'http:')
      || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Invalid Fabula origin');
  }
  return origin;
}
