import type { AuthUser, Role } from '../../lib/auth.js';
import { AppError, forbidden } from '../../lib/errors.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof STATUSES)[number];

// The whole state machine in one table: from -> to -> roles allowed to make that move.
// Anything not listed here is illegal, for everyone, including admin.
export const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  // Once food is ready, only ops (admin) can cancel: a rider may already be on the way.
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export type OrderForTransition = {
  status: OrderStatus;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  payment_status: 'PENDING' | 'PAID';
};

function assertOwnership(order: OrderForTransition, user: AuthUser) {
  if (user.role === 'customer' && order.customer_id !== user.sub) throw forbidden('Not your order');
  if (user.role === 'restaurant' && order.restaurant_id !== user.sub) throw forbidden('Not your order');
  if (user.role === 'rider' && order.rider_id !== user.sub) {
    throw forbidden('This order is not assigned to you');
  }
}

// Asking for the status the order already has is a harmless retry: allowed (no change) if this
// role could ever set that status and owns the order. Lets clients retry a request safely.
export function isAllowedNoOp(order: OrderForTransition, to: OrderStatus, user: AuthUser) {
  if (order.status !== to) return false;
  const roles = new Set(STATUSES.flatMap((from) => TRANSITIONS[from][to] ?? []));
  if (!roles.has(user.role)) throw forbidden(`Role ${user.role} cannot set status ${to}`);
  assertOwnership(order, user);
  return true;
}

// Throws an AppError if `user` may not move `order` to `to`. Pure: no I/O, easy to unit test.
export function assertTransition(order: OrderForTransition, to: OrderStatus, user: AuthUser) {
  const allowedRoles = TRANSITIONS[order.status][to];
  if (!allowedRoles) {
    throw new AppError(409, 'INVALID_TRANSITION', `Cannot move order from ${order.status} to ${to}`, {
      from: order.status,
      to,
      allowed: Object.keys(TRANSITIONS[order.status]),
    });
  }
  if (!allowedRoles.includes(user.role)) {
    throw forbidden(`Role ${user.role} cannot move an order from ${order.status} to ${to}`);
  }
  // Ownership: you can only act on your own orders.
  assertOwnership(order, user);
  // Business guards
  if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
    throw new AppError(409, 'PAYMENT_PENDING', 'Order cannot be accepted before payment succeeds');
  }
  if (to === 'PICKED_UP' && !order.rider_id) {
    throw new AppError(409, 'NO_RIDER_ASSIGNED', 'No rider has been assigned to this order yet');
  }
}
