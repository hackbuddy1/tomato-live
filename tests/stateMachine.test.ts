import { describe, expect, it } from 'vitest';
import { assertTransition, STATUSES, TRANSITIONS, type OrderForTransition } from '../src/modules/orders/stateMachine.js';
import { AppError } from '../src/lib/errors.js';

const base: OrderForTransition = {
  status: 'PLACED',
  customer_id: 'c1',
  restaurant_id: 'r1',
  rider_id: null,
  payment_status: 'PAID',
};
const admin = { sub: 'a1', role: 'admin' as const };

function codeOf(fn: () => void) {
  try {
    fn();
    return 'OK';
  } catch (e) {
    return (e as AppError).code;
  }
}

describe('order state machine', () => {
  it('allows the happy path', () => {
    expect(codeOf(() => assertTransition(base, 'ACCEPTED', { sub: 'r1', role: 'restaurant' }))).toBe('OK');
    expect(codeOf(() => assertTransition({ ...base, status: 'ACCEPTED' }, 'READY', { sub: 'r1', role: 'restaurant' }))).toBe('OK');
    const ready = { ...base, status: 'READY' as const, rider_id: 'd1' };
    expect(codeOf(() => assertTransition(ready, 'PICKED_UP', { sub: 'd1', role: 'rider' }))).toBe('OK');
    expect(codeOf(() => assertTransition({ ...ready, status: 'PICKED_UP' }, 'DELIVERED', { sub: 'd1', role: 'rider' }))).toBe('OK');
  });

  it('rejects every transition not in the table, even for admin', () => {
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        if (TRANSITIONS[from][to] || from === to) continue;
        expect(codeOf(() => assertTransition({ ...base, status: from }, to, admin))).toBe('INVALID_TRANSITION');
      }
    }
  });

  it('blocks accepting an unpaid order', () => {
    const unpaid = { ...base, payment_status: 'PENDING' as const };
    expect(codeOf(() => assertTransition(unpaid, 'ACCEPTED', { sub: 'r1', role: 'restaurant' }))).toBe('PAYMENT_PENDING');
  });

  it('enforces role and ownership', () => {
    expect(codeOf(() => assertTransition(base, 'ACCEPTED', { sub: 'c1', role: 'customer' }))).toBe('FORBIDDEN');
    expect(codeOf(() => assertTransition(base, 'ACCEPTED', { sub: 'other', role: 'restaurant' }))).toBe('FORBIDDEN');
    const ready = { ...base, status: 'READY' as const, rider_id: 'd1' };
    expect(codeOf(() => assertTransition(ready, 'PICKED_UP', { sub: 'd2', role: 'rider' }))).toBe('FORBIDDEN');
  });

  it('applies cancellation rules', () => {
    expect(codeOf(() => assertTransition(base, 'CANCELLED', { sub: 'c1', role: 'customer' }))).toBe('OK');
    const ready = { ...base, status: 'READY' as const };
    expect(codeOf(() => assertTransition(ready, 'CANCELLED', { sub: 'c1', role: 'customer' }))).toBe('FORBIDDEN');
    expect(codeOf(() => assertTransition(ready, 'CANCELLED', admin))).toBe('OK');
    expect(codeOf(() => assertTransition({ ...base, status: 'PICKED_UP' }, 'CANCELLED', admin))).toBe('INVALID_TRANSITION');
  });
});
