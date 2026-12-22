-- Capacity reservation: a pending offer holds one slot of the rider's capacity, so a rider
-- can never be offered more orders than they can carry. The CHECK makes over-capacity
-- impossible at the database level, whatever the application code does.
ALTER TABLE riders ADD COLUMN reserved int NOT NULL DEFAULT 0;
ALTER TABLE riders ADD CONSTRAINT riders_load_within_capacity
  CHECK (reserved >= 0 AND active_load + reserved <= capacity);

CREATE TABLE offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id     uuid NOT NULL REFERENCES users(id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','CANCELLED')),
  distance_km  double precision,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);

-- The two rules that make double assignment impossible, enforced by Postgres itself:
-- at most ONE live offer per order (an order is offered to one rider at a time) ...
CREATE UNIQUE INDEX offers_one_pending_per_order ON offers (order_id) WHERE status = 'PENDING';
-- ... and at most ONE accepted offer per order, ever.
CREATE UNIQUE INDEX offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';

CREATE INDEX offers_rider_pending_idx ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX offers_pending_expiry_idx ON offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX offers_order_idx ON offers (order_id, created_at);
CREATE INDEX orders_ready_unassigned_idx ON orders (updated_at) WHERE status = 'READY' AND rider_id IS NULL;
