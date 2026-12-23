# Tomato Live – order dispatch and live tracking backend

Order API, an async dispatch worker driven by a durable queue, rider location ingestion, SSE live tracking with ETA,
signed payment webhooks and an AI support endpoint. Node.js 22, Fastify, SQLite (built-in `node:sqlite`). No external services.

- **Demo console (one-click flow, live tracking, simple pages per role): `/app`**
- API docs (OpenAPI / Swagger UI): `/docs` – raw spec at `/docs/json`
- Architecture, data model, trade-offs and the walkthrough answers: [ARCHITECTURE.md](ARCHITECTURE.md)

## Run it

```bash
npm install
cp .env.example .env            # then export the variables, or just:
ENABLE_EVAL=true npm start      # http://localhost:3000  (docs at /docs)
npm test                        # 23 tests, ~15 s
```

Docker: `docker build -t tomato-live . && docker run -p 3000:3000 -e ENABLE_EVAL=true -e JWT_SECRET=... -v tomato-data:/data tomato-live`

### Simulator (G2)

```bash
ENABLE_EVAL=true PORT=3111 npm start &
BASE_URL=http://localhost:3111 ORDERS=200 RIDERS=100 DURATION_S=30 npm run simulate
```
Creates 200 orders and 100 riders that ping every 5 s, move, accept offers, pick up and deliver; then checks `/api/admin/invariants`.
Example run: 200/200 delivered, 0 double assignments, 0 riders over capacity, assignment latency after `READY` p50 ≈ 0.55 s, p95 ≈ 1 s
(dominated by the simulator's own 1 s offer polling).

## Test logins

| Role | Email | Password |
|---|---|---|
| admin | `admin@tomato.test` | value of `ADMIN_PASSWORD` (default `admin123`) |
| customer | `customer@tomato.test` | `customer123` |
| restaurant | `restaurant@tomato.test` | `restaurant123` |
| rider | `rider@tomato.test` | `rider123` |

`POST /api/auth/login {email,password}` → `{token}`; send `Authorization: Bearer <token>`. Set `SEED_DEMO=false` to skip the demo users.
New users: `POST /api/auth/register` (customer, restaurant – needs `lat`,`lng` – or rider).

## Endpoints

| Method + path | Who | Notes |
|---|---|---|
| `POST /api/orders` | customer | header `Idempotency-Key` required. Body `{restaurant_id, items:[{name,price,quantity}], delivery:{lat,lng}}` (`delivery` defaults to the customer's saved location; `total` can replace `items`). 201 new, 200 replay, 422 key reused with a different body |
| `GET /api/orders/:id` | participant / admin | includes `id, status, total, payment_status, rider_id, rider_location, eta_seconds` |
| `POST /api/orders/:id/status` | restaurant / rider / customer / admin | `{status}`; illegal → `409 ILLEGAL_TRANSITION`, wrong role → 403, unpaid accept → `409 PAYMENT_REQUIRED` |
| `GET /api/orders/:id/track` | participant / admin | SSE. Browser `EventSource`: add `?token=<jwt>` |
| `POST /api/riders/:id/location` | rider (self) | `{lat,lng}`; silent 60 s ⇒ offline |
| `GET /api/riders/:id/offers` | rider | `{offers:[{offer_id, order_id, expires_at, pickup, delivery, …}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | rider | 200 ok (also on repeat), 410 expired, 409 taken / at capacity |
| `POST /api/payments/webhook` | payment provider | HMAC signed, see below |
| `POST /api/support/ask` | any role | `{question, order_id?}` |
| `GET /api/admin/delays` · `/api/admin/invariants` · `/api/admin/stats` · `POST /api/admin/orders/:id/redispatch` | admin | ops views |
| `POST /api/eval/actors` | test hook | only with `ENABLE_EVAL=true` |
| `POST /api/dev/orders/:id/pay` | customer / admin | mock payment provider for the demo console: sends a correctly signed webhook (only with `ENABLE_EVAL=true`) |

Statuses: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. `CANCELLED` is allowed from `PLACED`/`ACCEPTED` (customer, restaurant, admin) and `READY` (admin only).
Error format everywhere: `{"error":{"code","message","details?","request_id"}}`.

### Payment webhook

```js
const raw = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { order_id, amount } });
const t = Math.floor(Date.now() / 1000);
const v1 = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET).update(`${t}.${raw}`).digest('hex');
// POST raw with header  X-Signature: t=${t},v1=${v1}
```
Bad signature or timestamp older than 5 min → 401. Same event id again → 200 `{duplicate:true}` and no effect. Wrong amount → 422.
Flow: place order → webhook → restaurant `ACCEPTED` → `READY` (dispatch starts).

### Live tracking

`GET /api/orders/:id/track` is Server-Sent Events (`text/event-stream`). Events: `snapshot` (on connect), `status`, `location`.
Every payload has `type`, `status`, `eta_seconds`, `eta_basis`, `rider_location{lat,lng,updated_at}`. The stream closes after `DELIVERED`/`CANCELLED`.
```bash
curl -N "http://localhost:3000/api/orders/$ID/track?token=$TOKEN"
```

## Feature status

| Item | Status |
|---|---|
| M1 Auth & roles (JWT), validation, one error format | done |
| M2 State machine, idempotent order creation | done |
| M3 Rider locations (in-memory grid + batched persistence), 60 s offline | done |
| M4 Dispatch: nearest rider in radius, 30 s accept window, parallel-safe, capacity | done, tested incl. races |
| M5 Live tracking SSE with updating ETA | done |
| M6 Signed webhook, replay-safe, accept only after payment | done |
| M7 AI support via tool calls + delay classification | done (rule-based agent tested; LLM path used only when `ANTHROPIC_API_KEY` is set and **not exercised in the tests**) |
| G1 Integration tests for dispatch races | done (`test/dispatch.test.js`) |
| G2 Simulator | done (`scripts/simulate.js`) |
| Bonus: rate limiting | done (token bucket per caller, 429) |
| Bonus: batching 2 orders, surge-aware assignment | not implemented |

## Decisions where the brief was open

- Payment does **not** auto-accept the order by default; the restaurant accepts it, and is refused until paid (`AUTO_ACCEPT_ON_PAYMENT=true` changes this).
- Order bodies accept a few aliases (`restaurantId`, `delivery_location`, `dropoff`, `qty`, top-level `lat/lng`).
- Webhook `amount` must equal the order total (or total × 100 for minor units).
- Offers are polled by riders; the `offers` response carries extra fields beyond `offer_id`/`order_id`.

## Configuration

See `.env.example`; every threshold (offer TTL, offline timeout, radius, SLAs) is an environment variable. Run **one instance** per database
(the location index and SSE hub are in memory) – see ARCHITECTURE.md for the multi-instance path.

## Deployment checklist

1. Deploy the Docker image (or `npm start`) with a persistent disk for `DB_PATH`.
2. Set `ENABLE_EVAL=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, a random `JWT_SECRET`, and an `ADMIN_PASSWORD`.
3. Check `/health`, `/docs` and the simulator against the public URL (it must stay up until 31 Jan).

## AI usage log

_Fill this in honestly before submitting._ Suggested format: tool used, what it generated, what you reviewed/changed/rewrote.

| Tool | Used for | What I checked or changed |
|---|---|---|
| Claude | first draft of the codebase, tests, docs | _e.g. read every module, ran the tests and simulator, changed …_ |
