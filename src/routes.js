'use strict';
const { AppError, bad, forbidden, notFound } = require('./errors');
const { point, STATUSES } = require('./orders');
const { sign } = require('./payments');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const sec = [{ bearerAuth: [] }];
const idParam = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };

function registerRoutes(app, ctx) {
  const { auth, stmt } = ctx;
  const anyRole = (opts) => auth([], opts);

  app.get('/health', { schema: { hide: true } }, async () => ({ ok: true, time: new Date(ctx.clock.now()).toISOString() }));
  app.get('/', { schema: { hide: true } }, async () => ({ name: 'Tomato Live', docs: '/docs', health: '/health' }));

  // ---------------------------------------------------------------- demo UI
  const appHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
  app.get('/app', { schema: { hide: true } }, async (req, reply) => reply.type('text/html; charset=utf-8').send(appHtml));

  // ---------------------------------------------------------------- auth
  app.post('/api/auth/register', {
    schema: {
      tags: ['auth'], summary: 'Register a customer, restaurant or rider',
      body: { type: 'object', properties: { role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] }, name: { type: 'string' }, email: { type: 'string' }, password: { type: 'string' }, lat: { type: 'number' }, lng: { type: 'number' }, capacity: { type: 'integer', description: 'riders only' } } },
    },
  }, async (req, reply) => reply.code(201).send(ctx.users.register(req.body)));

  app.post('/api/auth/login', {
    schema: { tags: ['auth'], summary: 'Log in and get a JWT', body: { type: 'object', properties: { email: { type: 'string' }, password: { type: 'string' } } } },
  }, async (req) => ctx.users.login(req.body));

  app.get('/api/restaurants', { preHandler: anyRole(), schema: { tags: ['orders'], summary: 'List restaurants', security: sec } },
    async () => ({ restaurants: ctx.users.listRestaurants() }));

  // ---------------------------------------------------------------- orders
  app.post('/api/orders', {
    preHandler: auth(['customer']),
    schema: {
      tags: ['orders'], summary: 'Place an order (idempotent)', security: sec,
      description: 'Send a unique `Idempotency-Key` header. Repeating the request with the same key and body returns the original order (200); the same key with a different body returns 422.',
      headers: { type: 'object', properties: { 'idempotency-key': { type: 'string' } } },
      body: {
        type: 'object',
        properties: {
          restaurant_id: { type: 'string' },
          items: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, price: { type: 'number' }, quantity: { type: 'integer' } } } },
          delivery: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } }, description: 'defaults to the customer saved location' },
          total: { type: 'number', description: 'only if items are not sent' },
        },
      },
    },
  }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.trim() || key.length > 255) {
      throw bad('Idempotency-Key header is required (1-255 chars)', [{ field: 'Idempotency-Key', message: 'required header' }]);
    }
    const { order, replay } = ctx.orders.createOrder(req.user, key.trim(), req.body);
    if (replay) reply.header('Idempotent-Replay', 'true');
    return reply.code(replay ? 200 : 201).send(ctx.orders.view(order));
  });

  app.get('/api/orders', { preHandler: anyRole(), schema: { tags: ['orders'], summary: 'My orders (latest 50)', security: sec } }, async (req) => {
    const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id' }[req.user.role];
    const rows = col
      ? stmt(`SELECT * FROM orders WHERE ${col} = ? ORDER BY created_at DESC LIMIT 50`).all(req.user.id)
      : stmt('SELECT * FROM orders ORDER BY created_at DESC LIMIT 50').all();
    return { orders: rows.map((o) => ctx.orders.view(o)) };
  });

  app.get('/api/orders/:id', { preHandler: anyRole(), schema: { tags: ['orders'], summary: 'Get an order', security: sec, params: idParam } },
    async (req) => ctx.orders.view(ctx.orders.getForUser(req.user, req.params.id)));

  app.post('/api/orders/:id/status', {
    preHandler: anyRole(),
    schema: {
      tags: ['orders'], summary: 'Move an order to a new status', security: sec, params: idParam,
      description: 'Legal flow: PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED. CANCELLED allowed from PLACED/ACCEPTED (customer, restaurant, admin) and READY (admin only). ACCEPTED requires a successful payment.',
      body: { type: 'object', properties: { status: { type: 'string', enum: STATUSES }, reason: { type: 'string' } }, required: ['status'] },
    },
  }, async (req) => ctx.orders.view(ctx.orders.changeStatus(req.user, req.params.id, req.body.status, req.body.reason)));

  app.get('/api/orders/:id/track', {
    preHandler: anyRole({ allowQueryToken: true }),
    schema: {
      tags: ['orders'], security: sec, params: idParam, summary: 'Live tracking (Server-Sent Events)',
      description: 'Streams `snapshot`, `status` and `location` events. EventSource cannot send headers, so `?token=<jwt>` is also accepted.',
    },
  }, async (req, reply) => {
    const order = ctx.orders.getForUser(req.user, req.params.id);
    ctx.tracking.stream(req, reply, order);
  });

  // ---------------------------------------------------------------- riders
  const ownRider = (req) => {
    if (req.user.role === 'rider' && req.user.id !== req.params.id) throw forbidden('You can only act for your own rider id');
  };

  app.post('/api/riders/:id/location', {
    preHandler: auth(['rider', 'admin']),
    schema: {
      tags: ['riders'], summary: 'Rider location ping (every ~5 s)', security: sec, params: idParam,
      body: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } }, required: ['lat', 'lng'] },
    },
  }, async (req) => {
    ownRider(req);
    const p = point(req.body);
    if (!p) throw bad('lat and lng are required', [{ field: 'lat', message: 'required' }, { field: 'lng', message: 'required' }]);
    if (req.user.role === 'admin' && !stmt("SELECT 1 FROM users WHERE id = ? AND role = 'rider'").get(req.params.id)) throw notFound('Rider');
    ctx.locations.ping(req.params.id, p.lat, p.lng); // memory only; persisted in batches
    ctx.tracking.onRiderPing(req.params.id);
    return { ok: true, server_time: new Date(ctx.clock.now()).toISOString() };
  });

  app.get('/api/riders/:id/offers', { preHandler: auth(['rider', 'admin']), schema: { tags: ['riders'], summary: 'Pending offers for a rider', security: sec, params: idParam } },
    async (req) => { ownRider(req); return { offers: ctx.dispatch.listOffers(req.params.id) }; });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    preHandler: auth(['rider', 'admin']),
    schema: {
      tags: ['riders'], summary: 'Accept an offer (within 30 s)', security: sec,
      params: { type: 'object', properties: { id: { type: 'string' }, offerId: { type: 'string' } }, required: ['id', 'offerId'] },
      description: '200 on success (also when repeated), 410 OFFER_EXPIRED if the 30 s passed, 409 if another rider got the order or this rider is at capacity.',
    },
  }, async (req) => {
    const r = ctx.dispatch.acceptOffer(req.user, req.params.id, req.params.offerId);
    return { ok: true, offer_id: req.params.offerId, order_id: r.offer.order_id, status: 'ACCEPTED', already_accepted: !!r.already };
  });

  // ---------------------------------------------------------------- payments
  app.post('/api/payments/webhook', {
    schema: {
      tags: ['payments'], summary: 'Payment provider webhook (HMAC signed)',
      description: 'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Duplicate event ids are acknowledged without reprocessing; bad signatures and stale timestamps get 401.',
      headers: { type: 'object', properties: { 'x-signature': { type: 'string' } } },
      body: { type: 'object', properties: { id: { type: 'string' }, type: { type: 'string' }, data: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'number' } } } } },
    },
  }, async (req, reply) => {
    const out = ctx.payments.handleWebhook(req.rawBody || Buffer.alloc(0), req.headers['x-signature']);
    return reply.code(out.status).send(out.body);
  });

  // Mock payment provider for the demo UI: builds and signs a payment.succeeded webhook for the order and
  // pushes it through the real webhook handler (so signature check and idempotency are exercised).
  app.post('/api/dev/orders/:id/pay', {
    preHandler: auth(['customer', 'admin']),
    schema: { tags: ['payments'], security: sec, params: idParam, summary: 'Mock provider: send a signed payment.succeeded webhook for this order (needs ENABLE_EVAL=true)' },
  }, async (req) => {
    if (!ctx.config.enableEval) throw new AppError(404, 'NOT_FOUND', 'Route not found');
    const o = ctx.orders.getForUser(req.user, req.params.id);
    const raw = Buffer.from(JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } }));
    const t = Math.floor(ctx.clock.now() / 1000);
    return ctx.payments.handleWebhook(raw, `t=${t},v1=${sign(ctx.config.webhookSecret, t, raw)}`).body;
  });

  // ---------------------------------------------------------------- AI support
  app.post('/api/support/ask', {
    preHandler: anyRole(),
    schema: {
      tags: ['support'], security: sec, summary: 'Ask support: "where is my order?" / "why is it late?"',
      description: 'Answers only from tool calls over real order data. The response lists every tool call used.',
      body: { type: 'object', properties: { question: { type: 'string' }, order_id: { type: 'string' } }, required: ['question'] },
    },
  }, async (req) => {
    const q = req.body.question;
    if (typeof q !== 'string' || !q.trim() || q.length > 1000) throw bad('question must be a string (1-1000 chars)', [{ field: 'question', message: 'required' }]);
    return ctx.support.ask(req.user, q.trim(), req.body.order_id);
  });

  // ---------------------------------------------------------------- admin / ops
  app.get('/api/admin/delays', { preHandler: auth(['admin']), schema: { tags: ['admin'], security: sec, summary: 'Classify delay reasons for all active orders' } },
    async () => ctx.delay.summary());

  app.get('/api/admin/orders/:id/delay', { preHandler: auth(['admin']), schema: { tags: ['admin'], security: sec, params: idParam, summary: 'Delay analysis of one order' } },
    async (req) => {
      const o = ctx.orders.getRow(req.params.id);
      if (!o) throw notFound('Order');
      return ctx.delay.classify(o);
    });

  app.post('/api/admin/orders/:id/redispatch', { preHandler: auth(['admin']), schema: { tags: ['admin'], security: sec, params: idParam, summary: 'Force a new dispatch round' } },
    async (req) => {
      const o = ctx.orders.getRow(req.params.id);
      if (!o) throw notFound('Order');
      ctx.dispatch.redispatch(o.id);
      return { ok: true };
    });

  // Safety check used by the simulator and tests: proves nothing was double-assigned or over capacity.
  app.get('/api/admin/invariants', { preHandler: auth(['admin']), schema: { tags: ['admin'], security: sec, summary: 'Check dispatch invariants' } }, async () => {
    const doubleAssigned = stmt(`SELECT order_id, COUNT(*) AS accepted_offers FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1`).all();
    const overCapacity = stmt(`SELECT o.rider_id, COUNT(*) AS active_orders, u.capacity FROM orders o JOIN users u ON u.id = o.rider_id
                               WHERE o.status IN ('READY','PICKED_UP') GROUP BY o.rider_id HAVING COUNT(*) > u.capacity`).all();
    const offerMismatch = stmt(`SELECT o.id AS order_id FROM orders o LEFT JOIN offers f ON f.order_id = o.id AND f.status = 'ACCEPTED' AND f.rider_id = o.rider_id
                                WHERE o.rider_id IS NOT NULL AND f.id IS NULL`).all();
    return { ok: !doubleAssigned.length && !overCapacity.length && !offerMismatch.length, double_assigned_orders: doubleAssigned, over_capacity_riders: overCapacity, assigned_without_accepted_offer: offerMismatch };
  });

  app.get('/api/admin/stats', { preHandler: auth(['admin']), schema: { tags: ['admin'], security: sec, summary: 'Runtime statistics' } }, async () => ({
    orders_by_status: Object.fromEntries(stmt('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all().map((r) => [r.status, r.n])),
    queue_depth: ctx.queue.depth(),
    riders: ctx.locations.stats(),
    sse_subscribers: ctx.hub.size(),
  }));

  // ---------------------------------------------------------------- test hook
  app.post('/api/eval/actors', {
    schema: {
      tags: ['eval'], summary: 'Test hook: create riders/restaurants/customers with tokens (needs ENABLE_EVAL=true)',
      body: { type: 'object', properties: { riders: { type: 'integer' }, restaurants: { type: 'integer' }, customers: { type: 'integer' }, near: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } }, rider_capacity: { type: 'integer' } } },
    },
  }, async (req) => {
    if (!ctx.config.enableEval) throw new AppError(404, 'NOT_FOUND', 'Route POST /api/eval/actors not found');
    return ctx.users.createEvalActors(req.body);
  });
}

module.exports = { registerRoutes };
