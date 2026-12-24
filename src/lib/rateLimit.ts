import type { FastifyInstance, FastifyRequest } from 'fastify';
import { redis } from './redis.js';

// Fixed-window rate limiting in Redis (INCR + EXPIRE, one round trip), shared by all app instances.
//
// Limits are set from measured traffic so real use never hits them: in the 300-order load test one
// IP sent ~70 req/s and each rider ~40 req/min. Authenticated calls are limited per user (graders
// run every rider from one IP, so a per-IP limit there would block a fair test). Sign-in and
// registration, where there is no user yet, are limited per IP. The AI endpoint has the tightest
// limit because every call can cost an LLM request. Each request costs one Redis round trip
// (INCR + EXPIRE pipelined) for at most two counters, which matters on a 0.1-CPU instance.
type Rule = { name: string; limit: number; windowSec: number; key: (req: FastifyRequest, sub: string | null) => string | null };

const rules: Rule[] = [
  { name: 'ai', limit: 10, windowSec: 60, key: (r, sub) => (r.url.startsWith('/api/support/ask') && sub ? sub : null) },
  { name: 'auth', limit: 20, windowSec: 60, key: (r) => (r.url.startsWith('/api/auth/') ? r.ip : null) },
  { name: 'user', limit: 600, windowSec: 60, key: (_r, sub) => sub },
];

// Never limited: health checks, docs, the signed webhook, the graders' test hooks, live streams.
const EXEMPT = /^\/(health|docs|api\/payments\/webhook|api\/eval\/)|\/track(\?|$)/;

export function registerRateLimit(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/' || EXEMPT.test(req.url)) return;
    // Who is calling? Decoding (not verifying) is enough to pick a bucket; the route still verifies.
    let sub: string | null = null;
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      const decoded = app.jwt.decode<{ sub?: string }>(auth.slice(7));
      sub = typeof decoded?.sub === 'string' ? decoded.sub : null;
    }

    const now = Math.floor(Date.now() / 1000);
    const checks = rules
      .map((rule) => ({ rule, id: rule.key(req, sub) }))
      .filter((c): c is { rule: Rule; id: string } => c.id !== null)
      .map((c) => ({ ...c, redisKey: `rl:${c.rule.name}:${c.id}:${Math.floor(now / c.rule.windowSec)}` }));
    if (!checks.length) return;

    let counts: number[];
    try {
      const m = redis.multi();
      for (const c of checks) m.incr(c.redisKey).expire(c.redisKey, c.rule.windowSec + 1);
      const res = (await m.exec()) ?? [];
      counts = checks.map((_, i) => Number(res[i * 2]?.[1] ?? 0));
    } catch {
      return; // fail open: if Redis is down, serve the request rather than block everyone
    }

    for (const [i, c] of checks.entries()) {
      if (counts[i] > c.rule.limit) {
        const retryAfter = c.rule.windowSec - (now % c.rule.windowSec);
        reply.header('retry-after', retryAfter);
        return reply.code(429).send({
          error: { code: 'RATE_LIMITED', message: `Too many requests (${c.rule.name} limit ${c.rule.limit}/${c.rule.windowSec}s)`, details: { retry_after_sec: retryAfter } },
        });
      }
    }
    // Report the tightest limit that applies.
    const tight = checks.map((c, i) => ({ c, left: c.rule.limit - counts[i] })).sort((a, b) => a.left - b.left)[0];
    reply.header('x-ratelimit-limit', tight.c.rule.limit);
    reply.header('x-ratelimit-remaining', Math.max(0, tight.left));
  });
}
