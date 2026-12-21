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

## Order state machine

```
PLACED --(restaurant, after payment)--> ACCEPTED --(restaurant)--> READY --(assigned rider)--> PICKED_UP --(rider)--> DELIVERED
PLACED / ACCEPTED --(customer, restaurant, admin)--> CANCELLED
READY --(admin only)--> CANCELLED
```

Any other move returns 409 `INVALID_TRANSITION`.

## Feature status

| ID | Feature | Status |
|----|---------|--------|
| M1 | Auth, roles, validation, error format | Done |
| M2 | State machine, idempotent order creation | Done |
| M3 | Rider location store, offline detection | Planned (Day 2) |
| M4 | Queue-driven dispatch, 30 s offers, concurrency safety | Planned (Day 3) |
| M5 | Live tracking (SSE) with ETA | Planned (Day 4) |
| M6 | Signed payment webhook | Planned (Day 2) |
| M7 | AI support with tool calls | Planned (Day 4) |
| G1 | Dispatch race integration tests | Planned |
| G2 | Simulator (200 orders, 100 riders) | Planned |

## AI usage log

| Date | Tool | What it helped with | What I checked or changed myself |
|------|------|---------------------|----------------------------------|
| 21 Dec | Claude | Day 1 scaffold: project setup, schema, auth, order routes, state machine, tests | |
