# Tomato Live

Order dispatch and live tracking backend for a food delivery app doing 50,000 orders a day in one city.

Stack: Node.js 22, TypeScript, Fastify, PostgreSQL, Redis (GEO + BullMQ queue), Zod validation, OpenAPI docs at `/docs`.

## Run locally

```bash
cp .env.example .env
docker compose up -d postgres redis
npm install
npm run dev          # migrates the DB, seeds the admin, starts on :3000
npm test             # needs a database called tomato_test
```

Or run everything in Docker: `docker compose up --build`.

## Test logins

| Role  | How to get a token |
|-------|--------------------|
| Admin | `POST /api/auth/login` with `ADMIN_EMAIL` / `ADMIN_PASSWORD` from `.env` |
| Any   | `POST /api/auth/register` (customer, restaurant, rider) |
| Bulk  | `POST /api/eval/actors` (when `ENABLE_EVAL_HOOKS=true`) |

## API conventions

* Auth: `Authorization: Bearer <JWT>`. Roles: customer, restaurant, rider, admin.
* Every error has one shape: `{ "error": { "code": "INVALID_TRANSITION", "message": "...", "details": {} } }`
* `POST /api/orders` needs an `Idempotency-Key` header. Same key + same body returns the original order (200, `Idempotent-Replayed: true`). Same key + different body returns 422 `IDEMPOTENCY_KEY_REUSED`.

## Payments (mock provider webhook)

`POST /api/payments/webhook` with header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.

| Case | Result |
|------|--------|
| Valid signature, new event | 200, order becomes `PAID` and moves `PLACED -> ACCEPTED` |
| Wrong secret, edited body, missing header | 401 `INVALID_SIGNATURE` |
| Timestamp older or newer than 5 minutes | 401 `SIGNATURE_EXPIRED` |
| The exact same signed request again | 409 `REPLAYED_EVENT`, nothing processed |
| Same event id re-signed (a provider retry) | 200 `{ duplicate: true }`, nothing processed |
| Amount differs from the order total | 422 `AMOUNT_MISMATCH` |

Try it: `npm run webhook -- <orderId> <amount> [baseUrl]`.

Set `AUTO_ACCEPT_ON_PAYMENT=false` to make the restaurant accept by hand instead. Asking for the status an order already has (for example `ACCEPTED` twice) returns 200 with no change, so client retries are safe.

## Rider locations

`POST /api/riders/:id/location` with `{ lat, lng, heading?, speed? }`, every ~5 s. Each ping is one Redis round trip (GEOADD + ZADD + HSET in a MULTI) and never touches Postgres. A sweeper removes riders silent for 60 s from the GEO set, so they stop being offered orders. `GET /api/riders/nearby?lat=&lng=&radius_km=` (admin) returns the closest online riders.

## Dispatch (queue-driven, 30 s offers)

Marking an order `READY` only puts a job on a BullMQ queue; a background worker (10 jobs in parallel) does the assignment, never the HTTP request.

1. The worker asks Redis GEO for the nearest online riders within 5 km (10 km after a few empty tries).
2. It reserves a capacity slot on the closest rider who has room and creates one offer that expires in 30 s.
3. The rider sees it at `GET /api/riders/:id/offers` and calls `POST /api/riders/:id/offers/:offerId/accept`.
4. If 30 s pass, or the rider rejects or goes offline, the offer ends, the slot is freed and the next rider is asked.

**No double assignment.** Every write locks the order row first; a partial unique index allows one `PENDING` and one `ACCEPTED` offer per order; assignment is `UPDATE ... WHERE rider_id IS NULL`.

**No over-capacity.** Slots are reserved with a conditional `UPDATE riders ... WHERE active_load + reserved < capacity`, and a `CHECK (active_load + reserved <= capacity)` constraint makes over-capacity impossible in the database.

**Late accept.** The database clock decides. An accept after `expires_at` gets 409 `OFFER_EXPIRED`, the offer is marked expired, the slot freed, and the order goes to the next rider.

**Self-healing.** A reconciler runs every 5 s from Postgres (the source of truth): it expires overdue offers and re-queues READY orders with no live offer, so a Redis restart that loses queued jobs is repaired within seconds.

## Order state machine

```
PLACED --(restaurant, after payment)--> ACCEPTED --(restaurant)--> READY --(assigned rider)--> PICKED_UP --(rider)--> DELIVERED
PLACED / ACCEPTED --(customer, restaurant, admin)--> CANCELLED
READY --(admin only)--> CANCELLED
```

Payment success moves `PLACED -> ACCEPTED` automatically. Any other move returns 409 `INVALID_TRANSITION`.

## Feature status

| ID | Feature | Status |
|----|---------|--------|
| M1 | Auth, roles, validation, error format | Done |
| M2 | State machine, idempotent order creation | Done |
| M3 | Rider location store, offline detection | Done |
| M4 | Queue-driven dispatch, 30 s offers, concurrency safety | Done |
| M5 | Live tracking (SSE) with ETA | Planned (Day 4) |
| M6 | Signed payment webhook | Done |
| M7 | AI support with tool calls | Planned (Day 4) |
| G1 | Dispatch race integration tests | Done (tests/dispatch.test.ts) |
| G2 | Simulator (200 orders, 100 riders) | Planned |

## AI usage log

| Date | Tool | What it helped with | What I checked or changed myself |
|------|------|---------------------|----------------------------------|
| 21 Dec | Claude | Day 1 scaffold: project setup, schema, auth, order routes, state machine, tests | Created the GitHub repo and pushed the code. Set up hosting myself: Neon Postgres (Singapore, direct non-pooled connection), Render Key Value with noeviction, Render web service with env vars. First deploy hung with no logs; reported it, applied the fix (tsx missing from production dependencies) and redeployed. Tested on the live /docs page: created actors, placed an order (201, total 240 computed by the server), sent the same request again and got 200 with the same order id. |
| 22 Dec | Claude | Day 2: payment webhook (HMAC, replay checks), Redis GEO location store, offline sweeper, tests | Reviewed every changed file in the VS Code Source Control diff before committing (signature check, payment processing, location store). Pushed and confirmed the Render deploy ran migration 002. Live health check showed redis: true. Paid my test order with the signed webhook script: 200, order became PAID and ACCEPTED. Sent a forged signature from the docs page: rejected with 401 INVALID_SIGNATURE. Pinged a rider (202, ONLINE), waited 70 s, saw OFFLINE, pinged again and it came back ONLINE. |
| 22 Dec | Claude | Day 2: dispatch worker (BullMQ), offers with 30 s expiry, accept/reject, capacity reservation, reconciler, race tests, live-check script | Committed and deployed Day 2, then ran npm run live-check against the live Render URL: 13/13 checks passed. Saw READY not assign inside the request, the worker offer the order to the nearest rider in 0.3 s, the offer move to the next rider after exactly 30 s, a late accept rejected with 409 OFFER_EXPIRED, another rider blocked from stealing the offer (404), a double tap on accept stay harmless, and the rider's capacity freed after delivery. |
