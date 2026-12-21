import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { pool, withTx } from '../../lib/db.js';
import { hashPassword, verifyPassword } from '../../lib/auth.js';
import { AppError, unauthorized } from '../../lib/errors.js';
import { config } from '../../config.js';

const latLng = { lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) };

const registerBody = z.object({
  name: z.string().min(1).max(100),
  email: z.email(),
  password: z.string().min(8).max(100),
  role: z.enum(['customer', 'restaurant', 'rider']), // admins cannot self-register
  location: z.object(latLng).optional(), // required for restaurants
  capacity: z.number().int().min(1).max(5).optional(), // riders
});

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/auth/register',
    { schema: { tags: ['auth'], body: registerBody } },
    async (req, reply) => {
      const b = req.body;
      if (b.role === 'restaurant' && !b.location) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Restaurants need a location {lat, lng}');
      }
      const hash = await hashPassword(b.password);
      const user = await withTx(async (tx) => {
        const exists = await tx.query('SELECT 1 FROM users WHERE email = $1', [b.email]);
        if (exists.rowCount) throw new AppError(409, 'EMAIL_TAKEN', 'Email already registered');
        const u = await tx.query(
          'INSERT INTO users (role, name, email, password_hash) VALUES ($1,$2,$3,$4) RETURNING id, role, name, email',
          [b.role, b.name, b.email, hash],
        );
        const id = u.rows[0].id;
        if (b.role === 'restaurant') {
          await tx.query('INSERT INTO restaurants (user_id, lat, lng) VALUES ($1,$2,$3)', [
            id,
            b.location!.lat,
            b.location!.lng,
          ]);
        }
        if (b.role === 'rider') {
          await tx.query('INSERT INTO riders (user_id, capacity) VALUES ($1,$2)', [id, b.capacity ?? 2]);
        }
        return u.rows[0];
      });
      const token = app.jwt.sign({ sub: user.id, role: user.role }, { expiresIn: '7d' });
      return reply.code(201).send({ user, token });
    },
  );

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['auth'],
        body: z.object({ email: z.email(), password: z.string().min(1) }),
      },
    },
    async (req) => {
      const r = await pool.query(
        'SELECT id, role, name, email, password_hash FROM users WHERE email = $1',
        [req.body.email],
      );
      const u = r.rows[0];
      if (!u?.password_hash || !(await verifyPassword(req.body.password, u.password_hash))) {
        throw unauthorized('Invalid email or password');
      }
      const token = app.jwt.sign({ sub: u.id, role: u.role }, { expiresIn: '7d' });
      return { user: { id: u.id, role: u.role, name: u.name, email: u.email }, token };
    },
  );
};

// Creates the admin account from env on first boot.
export async function seedAdmin() {
  const hash = await hashPassword(config.adminPassword);
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
     ON CONFLICT (email) DO NOTHING`,
    [config.adminEmail, hash],
  );
}
