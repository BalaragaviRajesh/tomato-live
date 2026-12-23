# Architecture

One deployable Node.js 22 process with clear modules. State lives in SQLite (WAL mode) via Node's built-in
`node:sqlite`; rider positions live in memory with batched persistence. No external services are needed to run it.

```
                     HTTP (Fastify)                                   background loops (same process)
 customer ──POST /api/orders──┐                                  ┌──────────────────────────────────┐
 restaurant ─POST …/status────┤   routes.js ── orders.js ──tx──► │ SQLite: users, orders, order_events│
 rider ──POST …/location──────┤        │          │              │ offers, jobs (queue), payment_events│
 rider ──POST …/accept────────┤        │          └─ enqueue ──► │ rider_locations (latest only)      │
 provider ─POST /payments/webhook      │   (same transaction = outbox)                                  │
 customer ─GET …/track (SSE)──┘        │                         └───────────────▲──────────────────┘
                                       │                                         │
        locations.js (in-memory grid index) ◄── ping (O(1)) ──┐        queue.js worker (250 ms tick + kick)
              │  flush every 1 s: 1 batched tx                │             │ dispatch job
              ▼                                               │             ▼
        rider_locations                          tracking.js ◄┴── hub.js ── dispatch.js
                                                 (SSE: snapshot / status / location+ETA)   │ offers, expiry, accept
                                                                                           ▼
                                                           delay.js + support.js (AI tools over the same data)
```

| Module | Responsibility |
|---|---|
| `routes.js` | HTTP contract, schemas (OpenAPI at `/docs`), role guards |
| `auth.js`, `users.js` | HS256 JWT, scrypt passwords, registration, eval test hook |
| `orders.js` | order creation (idempotent), the state machine, order view |
| `payments.js` | webhook signature verification, replay protection, applying payment |
| `locations.js` | latest rider position, grid index for nearest queries, offline detection |
| `queue.js` | durable job queue + worker loop (transactional outbox) |
| `dispatch.js` | offer creation, 30 s expiry, safe accept, capacity |
| `tracking.js`, `hub.js`, `eta.js` | SSE gateway, pub/sub, ETA |
| `support.js`, `delay.js` | AI support agent with tools, delay-reason classifier |

## Data model

- `users(id, role, name, email, pw_hash, lat, lng, capacity)` – one table for all four roles. A restaurant's id is its `restaurant_id`.
- `orders(id, customer_id, restaurant_id, rider_id, status, payment_status, total, items_json, pickup/drop coords, idem_key, idem_hash, *_at timestamps)`
  with `UNIQUE(customer_id, idem_key)`.
- `order_events(order_id, type, data, ts)` – append-only audit trail. It feeds the timeline, the delay classifier and the AI support tools.
- `offers(id, order_id, rider_id, status PENDING|ACCEPTED|EXPIRED|CANCELLED, expires_at, resolve_reason)` with two **partial unique indexes**:
  one `PENDING` and one `ACCEPTED` offer per order.
- `jobs(type, payload, dedupe_key, status, run_at, attempts)` – the dispatch queue; partial unique index on `dedupe_key` for live jobs.
- `payment_events(id PK)` – provider event ids; the primary key *is* the replay protection.
- `rider_locations(rider_id PK, lat, lng, ts)` – only the latest position per rider.

## Key flows

**Order → dispatch.** `POST /api/orders` (needs `Idempotency-Key`) creates `PLACED`. A signed webhook marks it `PAID`.
The restaurant moves it to `ACCEPTED` (rejected with `PAYMENT_REQUIRED` before payment) and then `READY`. In the *same transaction*
that sets `READY`, a `dispatch` job is inserted. The worker (never the HTTP request) picks it up, asks the location index for online riders
within 5 km of the restaurant, nearest first, skips riders without a free slot, and inserts a `PENDING` offer that expires after 30 s.
When the offer expires (sweeper every 250 ms) or the rider goes offline, the job runs again and the next-nearest rider is offered the order.
If nobody is free it retries every 2 s (and immediately when a rider delivers and frees a slot).

**Accept.** One `BEGIN IMMEDIATE` transaction: offer must belong to the rider and be `PENDING` and unexpired → order must still be
`READY` and unassigned → rider's active orders must be below capacity → `UPDATE orders SET rider_id=? WHERE id=? AND rider_id IS NULL`
must change exactly one row → offer becomes `ACCEPTED`.

**Tracking.** SSE `GET /api/orders/:id/track` sends a `snapshot`, then `status` events (payment, assignment, state changes) and `location` events
on each rider ping. Each carries `eta_seconds`. ETA = road-factor-adjusted haversine distance ÷ the rider's measured speed (EMA of recent pings,
clamped to 3–15 m/s). Legs: rider→customer when picked up; rider→restaurant + 2 min handling + restaurant→customer when assigned; a labelled rough
estimate (`eta_basis: "estimate"`) before that.

## Walkthrough answers

**How do you prevent double assignment?** Three independent layers. (1) Every state change runs in `BEGIN IMMEDIATE`, so
check-then-write cannot interleave. (2) The assignment is a *conditional* update (`… WHERE rider_id IS NULL`) whose changed-row count is checked.
(3) Partial unique indexes make a second live or accepted offer for the same order impossible at the database level. Capacity is checked inside the
same transaction, and pending offers reserve a slot so dispatch never over-offers. `GET /api/admin/invariants` and the tests verify
"no order with two accepted offers, no rider above capacity".

**What happens when a rider accepts after the timeout?** The offer's `expires_at` is checked inside the accept transaction. A late accept gets
`410 OFFER_EXPIRED`, the offer is marked `EXPIRED`, and a dispatch job is queued so the order moves on (usually it already has, because the sweeper expires
offers every 250 ms). The late rider is never assigned. If the order was meanwhile taken by someone else: `409 ORDER_NOT_AVAILABLE`. A repeated accept of an already
accepted offer returns `200` with `already_accepted: true`.

**How do location writes scale?** A ping touches only memory: update a `Map` entry and, if the rider crossed a 0.01° cell, move it in the grid index (O(1)).
The row is marked dirty and flushed in one transaction per second, so 1000 pings/s become at most (number of active riders) upserts per second. At 50 000
orders/day with ~5 000 concurrent riders, that is ~1 000 pings/s and ≤ 5 000 row-writes/s only in the worst case. Nearest queries scan just the cells inside the radius.
To go beyond one instance: shard the index by city/cell, or swap `locations.js` for Redis `GEOADD/GEOSEARCH` (same interface), keep pings as `GEOADD` with a TTL key per rider,
and replace `hub.js` with Redis pub/sub. Dispatch workers can then run on several instances because the accept path is already safe under concurrency.

## Payments

Header `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. The raw bytes are kept by a custom JSON parser, compared with
`timingSafeEqual`, and the timestamp must be within ±5 minutes (stale = replayed capture → `401`). Event ids are stored with a primary key, so a
re-delivery returns `200 {duplicate:true}` and changes nothing. Amount must match the order total (`422` otherwise). Payment never auto-accepts by default;
the restaurant's `ACCEPTED` is refused until the order is `PAID` (set `AUTO_ACCEPT_ON_PAYMENT=true` to accept automatically).

## AI support and delay classification

`POST /api/support/ask` exposes five tools (`find_my_orders`, `get_order_status`, `get_rider_location`, `get_order_timeline`, `classify_delay`), all
authorised for the caller. Without `ANTHROPIC_API_KEY` a rule-based agent calls the same tools and composes the answer from their output. With a key, the
model drives the tool calls; an answer without any tool call is rejected and falls back to the rule-based agent. The response lists every tool call. `delay.js`
derives reasons (`PAYMENT_PENDING`, `RESTAURANT_SLOW`, `NO_RIDER_AVAILABLE`, `RIDER_DID_NOT_ACCEPT`, `RIDER_SLOW_TO_PICKUP`, `RIDER_OFFLINE`, `DELIVERY_SLOW`, …) only from
stored timestamps/events/offers and attaches the evidence; `GET /api/admin/delays` summarises all active orders for ops.

## Trade-offs

- **SQLite + in-process queue/index instead of Postgres + Redis.** Zero infrastructure, strongly consistent, easy to reason about and test. The cost is a single
  writer instance. The interfaces (`locations`, `queue`, `hub`) are small so each can move to Redis/Postgres independently.
- **Pull-based offers** (`GET /offers` polling) as the contract demands; SSE/WebSocket for riders would cut latency.
- **Nearest by straight-line distance**, not road ETA. Fine for offering, ETA uses a road factor of 1.3.
- **Rate limiting is in-memory per caller**, so per-instance only.
- **Batching two orders on one route and surge-aware assignment are not implemented.**

## What I would do next

Redis GEO + pub/sub and Postgres for multi-instance; WebSocket channel for riders; route-aware batching (insertion heuristic over the rider's current stops);
surge pricing from demand/supply per cell; refunds for `REFUND_DUE`; metrics (Prometheus) and tracing.
