# Tomato Live

Order dispatch and live tracking backend for a food delivery app doing 50,000 orders a day in one city.

**Live:** https://tomato-live.onrender.com  |  **API docs:** https://tomato-live.onrender.com/docs  |  **Architecture:** [ARCHITECTURE.md](ARCHITECTURE.md)

Stack: Node.js 22, TypeScript, Fastify, PostgreSQL (Neon), Redis (GEO + BullMQ queue + pub/sub), Zod validation, OpenAPI docs at `/docs`, Gemini for AI support. Hosted on Render (free tier) with an UptimeRobot ping every 5 minutes so it does not sleep.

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

Demo accounts on the live deployment (created at startup only when `ENABLE_EVAL_HOOKS=true`). Password for all four: `tomato-demo-123`. Log in with `POST /api/auth/login`, then paste the token into **Authorize** on `/docs`.

| Role | Email |
|------|-------|
| Customer | `demo-customer@tomato.dev` |
| Restaurant | `demo-restaurant@tomato.dev` (located at 12.9716, 77.5946) |
| Rider | `demo-rider@tomato.dev` (capacity 2; ping a location to go online) |
| Admin | `demo-admin@tomato.dev` (can call `/api/ops/delays`, `/api/riders/nearby`) |

Other ways to get tokens: `POST /api/eval/actors` for many actors at once, `POST /api/auth/register` for your own customer, restaurant or rider, and the real admin from `ADMIN_EMAIL` / `ADMIN_PASSWORD` in `.env`.

## API conventions

* Auth: `Authorization: Bearer <JWT>`. Roles: customer, restaurant, rider, admin.
* Every error has one shape: `{ "error": { "code": "INVALID_TRANSITION", "message": "...", "details": {} } }`
* `POST /api/orders` body: `{ "restaurant_id": "...", "items": [{ "name": "Dosa", "price": 120, "qty": 2 }], "dropoff": { "lat": 12.98, "lng": 77.6 } }`. Items, prices and drop location are optional; the server computes `total` from prices, and an order with no prices takes its total from the payment.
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

## Live tracking (SSE)

`GET /api/orders/:id/track` is a Server-Sent Events stream. Browsers cannot set headers on `EventSource`, so the JWT can also go in the query string:

```js
const es = new EventSource(`https://tomato-live.onrender.com/api/orders/${orderId}/track?token=${jwt}`);
es.addEventListener('location', (e) => console.log(JSON.parse(e.data))); // rider position + fresh ETA
```

| Event | When | Payload |
|-------|------|---------|
| `snapshot` | on connect | status, rider location, ETA, delay info |
| `assigned` | a rider accepts | rider, ETA |
| `location` | every rider ping (~5 s) | rider lat/lng/speed, recalculated ETA |
| `status` | any status change | new status, ETA |
| `end` | delivered or cancelled | final status |

A comment line every 15 s keeps proxies from closing idle streams; `retry: 3000` makes browsers reconnect. Events fan out through Redis pub/sub (`track:<orderId>`), so several app instances can serve streams.

**ETA** = straight-line distance x 1.3 (road factor) / speed, where speed is the rider's measured speed if plausible (8 to 45 km/h), else 20 km/h. Each phase adds what is left: kitchen time (15 min after acceptance), finding a rider, rider to restaurant, 2 min handover, restaurant to customer. It recalculates on every ping.

## AI support

`POST /api/support/ask` with `{ "question": "Where is my order?", "order_id"?: "..." }` (customer or admin; a customer without `order_id` gets their latest order).

* Gemini answers through **function calls only**: `get_order_status`, `get_order_timeline`, `get_rider_location`, `get_eta`, `get_delay_analysis`, `list_recent_orders`. Each tool checks the asker may see that order.
* **Never invents a status:** the reply's `status` field always comes from the database, and the model's text is checked: it must name the real current status and no status the order has never been in. Otherwise it is discarded and a data-only answer is returned (`source: "template"`). The same happens when the model is unavailable or rate-limited.
* `GET /api/ops/delays` (admin): every active order with a classified delay reason (`KITCHEN_DELAY`, `NO_RIDERS_NEARBY`, `RIDERS_DECLINING`, `RIDER_SLOW_TO_RESTAURANT`, `RIDER_OFFLINE`, `SLOW_DELIVERY`, `PAYMENT_PENDING`, `ON_TRACK`) plus counts per reason. Classification is rule-based over the order's event timestamps, so every label is traceable.

Set `GEMINI_API_KEY` (and optionally `GEMINI_MODEL`) to enable the model.

## Load test and simulator

```bash
npx tsx scripts/simulate.ts https://tomato-live.onrender.com --riders=100 --orders=300 --duration=120
npm run live-check -- https://tomato-live.onrender.com   # 19 end-to-end checks
```

The simulator runs 100 independent rider loops (location every 5 s, offer polling every 2 s, ~10% of offers ignored on purpose), places and pays for orders at a steady rate, and finishes with the server's own integrity report (`GET /api/eval/integrity`). Use `npx tsx` rather than `npm run` for it in PowerShell, which drops the `--` npm needs to pass flags.

Result against the live free instance: **300/300 orders delivered, 0 double assignments, 0 capacity violations, 0 server errors** over 16,617 requests (70 req/s), p50 ~160 ms including the network trip from India. Details and trade-offs: [ARCHITECTURE.md](ARCHITECTURE.md).

## Bonus features

* **Batching:** a rider already heading to a restaurant within 1 km, with a drop going the same way, ranks ahead of a slightly nearer free rider. Offers carry `batch_with`.
* **Surge-aware assignment:** demand (READY orders waiting nearby) vs supply (free rider capacity nearby) gives `normal`, `busy` (x1.2) or `surge` (x1.5). Surge widens the dispatch radius immediately and strengthens batching. `GET /api/surge?lat=&lng=`.
* **Rate limiting:** Redis fixed windows: 600/min per user, 20/min per IP for sign-in, 10/min for AI support. Health, docs, webhook, test hooks and live streams are exempt. Returns 429 `RATE_LIMITED` with `Retry-After`.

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
| M5 | Live tracking (SSE) with ETA | Done |
| M6 | Signed payment webhook | Done |
| M7 | AI support with tool calls | Done |
| G1 | Dispatch race integration tests | Done (tests/dispatch.test.ts) |
| G2 | Simulator (200 orders, 100 riders) | Done (scripts/simulate.ts; 300 orders verified live) |
| Bonus | Batching 2 orders on one route | Done |
| Bonus | Surge-aware assignment | Done |
| Bonus | Rate limiting | Done |

## AI usage log

| Date | Tool | What it helped with | What I checked or changed myself |
|------|------|---------------------|----------------------------------|
| 21 Dec | Claude | Project setup, schema, auth, order routes, state machine, tests | Created the GitHub repo and pushed the code. Set up hosting myself: Neon Postgres (Singapore, direct non-pooled connection), Render Key Value with noeviction, Render web service with env vars. First deploy hung with no logs; reported it, applied the fix (tsx missing from production dependencies) and redeployed. Tested on the live /docs page: created actors, placed an order (201, total 240 computed by the server), sent the same request again and got 200 with the same order id. |
| 22 Dec | Claude | Payment webhook (HMAC, replay checks), Redis GEO location store, offline sweeper, tests | Reviewed every changed file in the VS Code Source Control diff before committing (signature check, payment processing, location store). Pushed and confirmed the Render deploy ran migration 002. Live health check showed redis: true. Paid my test order with the signed webhook script: 200, order became PAID and ACCEPTED. Sent a forged signature from the docs page: rejected with 401 INVALID_SIGNATURE. Pinged a rider (202, ONLINE), waited 70 s, saw OFFLINE, pinged again and it came back ONLINE. |
| 22 Dec | Claude | Dispatch worker (BullMQ), offers with 30 s expiry, accept/reject, capacity reservation, reconciler, race tests, live-check script | Committed and deployed Day 2, then ran npm run live-check against the live Render URL: 13/13 checks passed. Saw READY not assign inside the request, the worker offer the order to the nearest rider in 0.3 s, the offer move to the next rider after exactly 30 s, a late accept rejected with 409 OFFER_EXPIRED, another rider blocked from stealing the offer (404), a double tap on accept stay harmless, and the rider's capacity freed after delivery. |
| 23 Dec | Claude | SSE tracking hub (Redis pub/sub), ETA model, Gemini tool-calling support bot with grounding check, delay classifier, ops delay report, tests; then model fallback and ListModels discovery | Added GEMINI_API_KEY on Render. Resolved a README merge conflict caused by an edit made on GitHub. Ran npm run live-check against the live URL after each deploy: 19/19 every time. First runs fell back to data-only answers; used the NOTE field to find the cause step by step (Gemini HTTP 503, then timeouts, then a retired model returning 404), applied the fixes (low thinking effort, try next model, discover models via ListModels) and confirmed the live bot answering through Gemini tool calls: "Status: PICKED_UP ... about 0.7 kilometers away ... about 3 minutes", matching the real order data. Also saw the SSE stream send a snapshot, push rider locations with the ETA counting down, push status changes and end on delivery. |
| 24 Dec | Claude | Load simulator, integrity report endpoint, batching, surge-aware assignment, rate limiting, ARCHITECTURE.md; also the 23 Dec fix letting the free database sleep when idle (DB-free /health, activity-gated reconciler) | Set up an UptimeRobot monitor (5-minute checks) so the free instance never sleeps. Ran the simulator against the live URL at full scale (100 riders, 300 orders in 2 minutes) four times: every run delivered 300/300 with 0 double assignments, 0 capacity violations and 0 server errors, confirmed by the server's integrity report. Spotted that the first bonus version tripled response times (p50 160 ms to 220 ms, READY to assigned p50 1.7 s to 6.2 s), asked for a fix, and verified the sped-up version brought the typical case back (p50 134 ms, READY to assigned 2.8 s); the remaining slow tail looks like CPU throttling on the 0.1-CPU free plan. Live check 19/19 with Gemini answering. |
| 25 Dec | Claude | Final checks: orders without prices take their total from the payment, demo test logins, README and log tidy-up | Merged a README edit made on GitHub, keeping the local version. Did a reviewer-style dry run in incognito: the welcome JSON and /docs load, the demo customer login on /docs returns 200 with a token (rate-limit headers visible), the repo is public and the README shows the live links and test logins. Both ARCHITECTURE.md diagrams render in a normal window (incognito blocks the diagram frame). Final npm run live-check against the live URL: 19/19, including the offer timeout to the next rider, a late accept rejected with 409 OFFER_EXPIRED, and Gemini answering from real order data. |
