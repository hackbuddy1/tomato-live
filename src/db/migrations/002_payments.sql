-- Every webhook event we have processed. The primary key on the provider's event id
-- is what makes processing idempotent: the same event can only be inserted once.
CREATE TABLE payment_events (
  id             text PRIMARY KEY,           -- provider event id, e.g. "evt_123"
  order_id       uuid REFERENCES orders(id),
  type           text NOT NULL,
  amount         numeric(12,2),
  signature_hash text NOT NULL,              -- sha256 of the X-Signature header, to spot exact replays
  received_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_events_order_idx ON payment_events (order_id);
