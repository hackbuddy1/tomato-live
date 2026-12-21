import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type AuthUser = { sub: string; role: Role };

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AuthUser;
    user: AuthUser;
  }
}

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(pw, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

export async function verifyPassword(pw: string, stored: string) {
  const [saltHex, hashHex] = stored.split(':');
  const hash = await scryptAsync(pw, Buffer.from(saltHex, 'hex'), 64);
  return timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
}

// preHandler factory: checks the Bearer JWT and, optionally, the role.
export function requireAuth(...roles: Role[]) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    try {
      await req.jwtVerify();
    } catch {
      throw unauthorized();
    }
    if (roles.length && !roles.includes(req.user.role)) {
      throw forbidden(`Requires role: ${roles.join(' or ')}`);
    }
  };
}
