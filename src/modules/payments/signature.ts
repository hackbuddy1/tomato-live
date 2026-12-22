import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../lib/errors.js';

// Header format (Stripe-style): X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
// Several v1 values are allowed so a provider can rotate secrets.
export const TOLERANCE_SEC = 300; // events older (or newer) than 5 minutes are treated as replays

export function computeSignature(secret: string, t: number | string, rawBody: string) {
  return createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
}

export function parseSignatureHeader(header: string | undefined) {
  if (!header) return null;
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't' && v && /^\d+$/.test(v)) t = Number(v);
    if (k === 'v1' && v && /^[0-9a-f]{64}$/i.test(v)) v1.push(v.toLowerCase());
  }
  return t !== null && v1.length ? { t, v1 } : null;
}

// Throws unless the header proves the body came from someone holding the secret, recently.
export function verifySignature(
  header: string | undefined,
  rawBody: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
) {
  const parsed = parseSignatureHeader(header);
  if (!parsed) throw new AppError(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature header');

  // 1. Freshness: a captured request replayed later fails here even though its signature is genuine.
  if (Math.abs(nowSec - parsed.t) > TOLERANCE_SEC) {
    throw new AppError(401, 'SIGNATURE_EXPIRED', `Signature timestamp is outside the ${TOLERANCE_SEC}s window`);
  }
  // 2. Authenticity: recompute the HMAC over the exact raw bytes and compare in constant time.
  const expected = Buffer.from(computeSignature(secret, parsed.t, rawBody), 'hex');
  const ok = parsed.v1.some((sig) => {
    const given = Buffer.from(sig, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!ok) throw new AppError(401, 'INVALID_SIGNATURE', 'Signature does not match the request body');
  return parsed;
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
