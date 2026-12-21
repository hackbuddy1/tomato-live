CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Every actor (customer, restaurant, rider, admin) is a user. The role lives in the JWT.
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  lat     double precision NOT NULL,
  lng     double precision NOT NULL
);

-- Live location is NOT stored here (it lives in Redis GEO). Postgres keeps the
-- capacity counters because they must be changed inside the same transaction
-- as an assignment.
CREATE TABLE riders (
  user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity    int  NOT NULL DEFAULT 2 CHECK (capacity > 0),
  active_load int  NOT NULL DEFAULT 0,
  CHECK (active_load >= 0 AND active_load <= capacity)
);

CREATE TABLE orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      uuid NOT NULL REFERENCES users(id),
  restaurant_id    uuid NOT NULL REFERENCES users(id),
  rider_id         uuid REFERENCES users(id),
  status           text NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status   text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID')),
  items            jsonb NOT NULL,
  total            numeric(10,2) NOT NULL CHECK (total >= 0),
  pickup_lat       double precision NOT NULL,
  pickup_lng       double precision NOT NULL,
  drop_lat         double precision NOT NULL,
  drop_lng         double precision NOT NULL,
  idempotency_key  text NOT NULL,
  request_hash     text NOT NULL,
  cancel_reason    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- Idempotency: the same customer can never create two orders with one key,
  -- even if both requests arrive at the same instant.
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX orders_status_idx ON orders (status);
CREATE INDEX orders_rider_idx ON orders (rider_id) WHERE rider_id IS NOT NULL;

-- Append-only history. Used for the timeline, AI support answers and delay classification.
CREATE TABLE order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type        text NOT NULL,
  from_status text,
  to_status   text,
  actor_id    uuid,
  data        jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_idx ON order_events (order_id, id);
