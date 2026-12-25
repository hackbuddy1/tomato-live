import { withTx } from '../../lib/db.js';
import { AppError, notFound } from '../../lib/errors.js';
import { bus, type OrderChanged } from '../../lib/bus.js';
import { config } from '../../config.js';
import { addEvent, type OrderRow } from '../orders/service.js';

export type PaymentEvent = {
  id: string;
  type: string;
  data: { order_id: string; amount?: number };
};

export type PaymentResult =
  | { result: 'processed'; order: OrderRow }
  | { result: 'duplicate' }
  | { result: 'recorded' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The amount must match the order total. Accept rupees (240) or minor units (24000 paise).
function amountMatches(amount: number | undefined, total: number) {
  if (amount === undefined) return true;
  return Math.abs(amount - total) < 0.01 || Math.abs(amount - total * 100) < 0.5;
}

export async function processPaymentEvent(ev: PaymentEvent, signatureHash: string): Promise<PaymentResult> {
  if (!UUID.test(ev.data.order_id)) throw notFound('Order');

  const out = await withTx(async (tx) => {
    // Idempotency: the event id is a primary key, so a second delivery inserts nothing.
    const ins = await tx.query(
      `INSERT INTO payment_events (id, order_id, type, amount, signature_hash)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [ev.id, ev.data.order_id, ev.type, ev.data.amount ?? null, signatureHash],
    );
    if (!ins.rowCount) {
      const prev = await tx.query('SELECT signature_hash FROM payment_events WHERE id = $1', [ev.id]);
      // Byte-for-byte the same signed request again = a replay attack, so reject it.
      // Same event re-signed with a new timestamp = a normal provider retry, so acknowledge it.
      if (prev.rows[0]?.signature_hash === signatureHash) {
        throw new AppError(409, 'REPLAYED_EVENT', 'This exact webhook request was already received');
      }
      return { result: 'duplicate' as const };
    }

    const r = await tx.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [ev.data.order_id]);
    if (!r.rowCount) throw notFound('Order'); // throwing rolls back the event row, so a retry can succeed later
    const order = r.rows[0];

    if (ev.type !== 'payment.succeeded') {
      await addEvent(tx, order.id, 'PAYMENT_EVENT', { data: { event_id: ev.id, type: ev.type } });
      return { result: 'recorded' as const };
    }
    // An order created without prices has total 0: the amount paid becomes its total.
    if (order.total === 0 && ev.data.amount && ev.data.amount > 0) {
      await tx.query('UPDATE orders SET total = $2 WHERE id = $1', [order.id, Math.round(ev.data.amount * 100) / 100]);
      order.total = Math.round(ev.data.amount * 100) / 100;
    }
    if (!amountMatches(ev.data.amount, order.total)) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'Payment amount does not match the order total', {
        amount: ev.data.amount,
        total: order.total,
      });
    }
    if (order.payment_status === 'PAID') return { result: 'duplicate' as const };

    await tx.query("UPDATE orders SET payment_status = 'PAID', updated_at = now() WHERE id = $1", [order.id]);
    await addEvent(tx, order.id, 'PAYMENT_SUCCEEDED', { data: { event_id: ev.id, amount: ev.data.amount } });

    // The order is accepted only after payment succeeds. With auto-accept on, payment
    // moves PLACED -> ACCEPTED straight away; with it off, the restaurant accepts manually.
    let change: OrderChanged | null = null;
    if (config.autoAcceptOnPayment && order.status === 'PLACED') {
      await tx.query("UPDATE orders SET status = 'ACCEPTED', updated_at = now() WHERE id = $1", [order.id]);
      await addEvent(tx, order.id, 'STATUS_ACCEPTED', {
        from: 'PLACED',
        to: 'ACCEPTED',
        data: { reason: 'payment succeeded' },
      });
      change = { orderId: order.id, from: 'PLACED', to: 'ACCEPTED', riderId: order.rider_id };
    }
    const updated = await tx.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [order.id]);
    return { result: 'processed' as const, order: updated.rows[0], change };
  });

  if (out.result === 'processed') {
    if (out.change) bus.emit('order.changed', out.change); // after commit
    return { result: 'processed', order: out.order };
  }
  return out;
}
