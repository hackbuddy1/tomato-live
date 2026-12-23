import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth, type AuthUser } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';
import { pool } from '../../lib/db.js';
import { assertCanView, getOrderRow, type OrderRow } from '../orders/service.js';
import { STATUSES } from '../orders/stateMachine.js';
import { buildState, loadOrderState, type OrderState } from '../tracking/state.js';
import { haversineKm } from '../tracking/eta.js';
import type { TimelineEvent } from './delay.js';
import { askGemini } from './gemini.js';

const timeIST = (iso: string | Date) =>
  new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });

// Statuses the order has actually been in, from its own timeline.
function historyStatuses(s: OrderState) {
  const seen = new Set<string>(['PLACED', s.order.status]);
  for (const e of s.events) if (e.type.startsWith('STATUS_')) seen.add(e.type.slice(7));
  return seen;
}

// The guard behind "never invent a status": the model's text must name the real current status,
// and may not name any status the order has never been in. Otherwise we discard it.
export function isGrounded(text: string, s: OrderState) {
  if (!text.includes(s.order.status)) return false;
  const allowed = historyStatuses(s);
  return STATUSES.every((code) => allowed.has(code) || !new RegExp(`\\b${code}\\b`).test(text));
}

// Deterministic answer built straight from the data: used when the model is unavailable,
// rate-limited, or gives an answer that fails the grounding check.
export function templateAnswer(question: string, s: OrderState) {
  const o = s.order;
  const eta = s.eta.eta_minutes ? ` Expected delivery in about ${s.eta.eta_minutes} minutes (around ${timeIST(s.eta.eta_at!)}).` : '';
  const loc = s.rider?.location;
  const stale = s.rider && loc && !loc.online ? " We haven't had a location update from your delivery partner in the last minute." : '';
  let where: string;
  switch (o.status) {
    case 'PLACED':
      where = 'We have your order, but the payment is not confirmed yet (Status: PLACED). It goes to the restaurant as soon as the payment succeeds.';
      break;
    case 'ACCEPTED':
      where = `The restaurant is preparing your food (Status: ACCEPTED).${eta}`;
      break;
    case 'READY':
      where = o.rider_id
        ? `Your food is ready and your delivery partner is heading to the restaurant${loc ? `, about ${haversineKm(loc, { lat: o.pickup_lat, lng: o.pickup_lng }).toFixed(1)} km away` : ''} (Status: READY).${eta}${stale}`
        : `Your food is ready and we are assigning a delivery partner (Status: READY).${eta}`;
      break;
    case 'PICKED_UP':
      where = `Your order is on the way${loc ? `, about ${haversineKm(loc, { lat: o.drop_lat, lng: o.drop_lng }).toFixed(1)} km from you` : ''} (Status: PICKED_UP).${eta}${stale}`;
      break;
    case 'DELIVERED': {
      const at = s.events.find((e) => e.type === 'STATUS_DELIVERED')?.created_at;
      where = `Your order was delivered${at ? ` at ${timeIST(at)}` : ''} (Status: DELIVERED).`;
      break;
    }
    default:
      where = `This order was cancelled (Status: CANCELLED).${o.cancel_reason ? ` Reason: ${o.cancel_reason}.` : ''}`;
  }
  const asksWhy = /\b(why|late|delay|delayed|taking so long|stuck|slow)\b/i.test(question);
  if (!asksWhy) return where;
  if (s.delay.reason_code === 'ON_TRACK' && !s.delay.is_late) return `Your order is not late. ${where}`;
  const late = s.delay.is_late ? ` It is running about ${s.delay.minutes_late} minutes behind the promised time.` : '';
  return `${s.delay.reason}${late} ${where}`;
}

async function resolveOrderId(user: AuthUser, orderId?: string) {
  if (orderId) return orderId;
  if (user.role !== 'customer') throw new AppError(400, 'VALIDATION_ERROR', 'order_id is required');
  // The customer's most recent active order, else their most recent order.
  const r = await pool.query(
    `SELECT id FROM orders WHERE customer_id = $1
     ORDER BY (status NOT IN ('DELIVERED','CANCELLED')) DESC, created_at DESC LIMIT 1`,
    [user.sub],
  );
  return (r.rows[0]?.id as string | undefined) ?? null;
}

export const supportRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/api/support/ask',
    {
      preHandler: requireAuth('customer', 'admin'),
      schema: {
        tags: ['support'],
        summary: 'AI support: "where is my order?", "why is it late?" (grounded in real order data)',
        body: z.object({ question: z.string().min(1).max(1000), order_id: z.uuid().optional() }),
      },
    },
    async (req) => {
      const orderId = await resolveOrderId(req.user, req.body.order_id);
      if (!orderId) return { answer: "I couldn't find any orders on your account.", order_id: null, source: 'template', tools_used: [] };
      assertCanView(await getOrderRow(orderId), req.user);
      const state = await loadOrderState(orderId);

      let answer = templateAnswer(req.body.question, state);
      let source = 'template';
      let toolsUsed = ['get_order_status', 'get_eta', 'get_delay_analysis'];
      let model: string | undefined;
      let note: string | undefined;
      try {
        const g = await askGemini(req.body.question, orderId, req.user);
        if (isGrounded(g.text, state)) {
          answer = g.text;
          source = 'gemini';
          toolsUsed = g.toolsUsed;
          model = g.model;
        } else {
          note = 'Model answer failed the grounding check, so a data-only answer was used.';
          req.log.warn({ text: g.text }, 'ungrounded model answer discarded');
        }
      } catch (e) {
        note = `AI model unavailable (${(e as Error).message}), so a data-only answer was used.`;
      }

      return {
        answer,
        order_id: orderId,
        status: state.order.status, // always straight from the database
        eta_minutes: state.eta.eta_minutes,
        delay: {
          is_late: state.delay.is_late,
          minutes_late: state.delay.minutes_late,
          reason_code: state.delay.reason_code,
          reason: state.delay.reason,
        },
        source,
        ...(model ? { model } : {}),
        tools_used: toolsUsed,
        ...(note ? { note } : {}),
      };
    },
  );

  app.get(
    '/api/ops/delays',
    {
      preHandler: requireAuth('admin'),
      schema: {
        tags: ['support'],
        summary: 'Ops view: active orders with a classified delay reason, plus counts per reason',
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(500).default(200) }),
      },
    },
    async (req) => {
      const r = await pool.query<OrderRow>(
        "SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT $1",
        [req.query.limit],
      );
      const ev = await pool.query<TimelineEvent & { order_id: string }>(
        'SELECT order_id, type, created_at, data FROM order_events WHERE order_id = ANY($1::uuid[]) ORDER BY id',
        [r.rows.map((o) => o.id)],
      );
      const byOrder = new Map<string, TimelineEvent[]>();
      for (const e of ev.rows) {
        if (!byOrder.has(e.order_id)) byOrder.set(e.order_id, []);
        byOrder.get(e.order_id)!.push(e);
      }
      const now = new Date();
      const rows = await Promise.all(r.rows.map((o) => buildState(o, byOrder.get(o.id) ?? [], now)));
      const summary: Record<string, number> = {};
      for (const s of rows) summary[s.delay.reason_code] = (summary[s.delay.reason_code] ?? 0) + 1;
      return {
        summary,
        late: rows.filter((s) => s.delay.is_late).length,
        orders: rows
          .map((s) => ({
            order_id: s.order.id,
            status: s.order.status,
            stage: s.delay.stage,
            is_late: s.delay.is_late,
            minutes_late: s.delay.minutes_late,
            reason_code: s.delay.reason_code,
            reason: s.delay.reason,
            eta_minutes: s.eta.eta_minutes,
            stage_minutes: s.delay.stage_minutes,
          }))
          .sort((a, b) => b.minutes_late - a.minutes_late),
      };
    },
  );
};
