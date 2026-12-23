'use strict';
const Fastify = require('fastify');
const swagger = require('@fastify/swagger');
const swaggerUi = require('@fastify/swagger-ui');

const { loadConfig } = require('./config');
const { AppError } = require('./errors');
const { openDb, makeTx, makeStmt } = require('./db');
const { authenticate } = require('./auth');
const { createHub } = require('./hub');
const { createLocationStore } = require('./locations');
const { createQueue } = require('./queue');
const { createOrderService } = require('./orders');
const { createPayments } = require('./payments');
const { createTracking } = require('./tracking');
const { createDispatch } = require('./dispatch');
const { createDelayClassifier } = require('./delay');
const { createSupport } = require('./support');
const { createUsers } = require('./users');
const { registerRoutes } = require('./routes');

// Builds the whole application. Everything is created per call (no module-level singletons), so tests can
// start several isolated instances with their own in-memory database and fake clock.
async function createApp(overrides = {}) {
  const config = { ...loadConfig(), ...overrides };
  const clock = overrides.clock || { now: () => Date.now() };
  const db = openDb(config.dbPath);

  const ctx = { config, clock, db, tx: makeTx(db), stmt: makeStmt(db), hub: createHub() };
  ctx.locations = createLocationStore(ctx);
  ctx.queue = createQueue(ctx);
  ctx.orders = createOrderService(ctx);
  ctx.payments = createPayments(ctx);
  ctx.tracking = createTracking(ctx);
  ctx.delay = createDelayClassifier(ctx);
  ctx.dispatch = createDispatch(ctx);
  ctx.support = createSupport(ctx);
  ctx.users = createUsers(ctx);
  ctx.auth = authenticate(ctx);

  ctx.locations.load();
  ctx.users.seed();

  const app = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
    bodyLimit: 1024 * 1024,
    trustProxy: true,
    genReqId: () => require('crypto').randomUUID(),
  });
  ctx.log = app.log;
  app.decorate('ctx', ctx);

  // Keep the raw bytes of JSON bodies: the payment webhook signature is computed over them.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body;
    if (body.length === 0) return done(null, {});
    try { done(null, JSON.parse(body.toString('utf8'))); } catch { done(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON')); }
  });

  // One consistent error format for every failure: { error: { code, message, details?, request_id } }
  app.setErrorHandler((err, req, reply) => {
    let status = 500, code = 'INTERNAL_ERROR', message = 'Internal server error', details;
    if (err instanceof AppError) {
      ({ status, code, message, details } = err);
    } else if (err.validation) {
      status = 400; code = 'VALIDATION_ERROR';
      message = `Invalid ${err.validationContext || 'request'}`;
      details = err.validation.map((v) => ({ field: (v.instancePath || '').replace(/^\//, '').replace(/\//g, '.') || v.params?.missingProperty || err.validationContext, message: v.message }));
    } else if (err.statusCode && err.statusCode < 500) {
      status = err.statusCode;
      code = err.code === 'FST_ERR_CTP_BODY_TOO_LARGE' ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST';
      message = err.message;
    } else {
      req.log.error({ err }, 'unhandled error');
    }
    const body = { error: { code, message, request_id: req.id } };
    if (details) body.error.details = details;
    reply.status(status).send(body);
  });
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({ error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url.split('?')[0]} not found`, request_id: req.id } });
  });

  // Simple in-memory token bucket per caller (bonus: rate limiting). 0 disables.
  if (config.rateLimitPerMin > 0) {
    const buckets = new Map();
    const limit = config.rateLimitPerMin;
    const exempt = (url) => url.startsWith('/docs') || url.startsWith('/health') || url.startsWith('/api/eval') || url.startsWith('/api/payments/webhook');
    app.addHook('onRequest', async (req, reply) => {
      if (exempt(req.url)) return;
      const key = req.headers.authorization || req.ip;
      const now = clock.now();
      let b = buckets.get(key);
      if (!b) { b = { tokens: limit, ts: now }; buckets.set(key, b); }
      b.tokens = Math.min(limit, b.tokens + ((now - b.ts) / 60_000) * limit);
      b.ts = now;
      if (b.tokens < 1) {
        const retry = Math.ceil(((1 - b.tokens) / limit) * 60);
        reply.header('Retry-After', String(retry));
        throw new AppError(429, 'RATE_LIMITED', 'Too many requests', { retry_after_s: retry });
      }
      b.tokens -= 1;
    });
    const gc = setInterval(() => { const cutoff = clock.now() - 120_000; for (const [k, b] of buckets) if (b.ts < cutoff) buckets.delete(k); }, 60_000);
    gc.unref();
    app.addHook('onClose', async () => clearInterval(gc));
  }

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: { title: 'Tomato Live API', version: '1.0.0', description: 'Order dispatch and live tracking backend. Authenticate with a JWT from /api/auth/login (Authorize button).' },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      tags: [{ name: 'auth' }, { name: 'orders' }, { name: 'riders' }, { name: 'payments' }, { name: 'support' }, { name: 'admin' }, { name: 'eval' }],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  registerRoutes(app, ctx);

  // ---- Background loops (the "dispatch worker") ---------------------------------------------------------
  const timers = [];
  const every = (ms, fn) => {
    const t = setInterval(() => { try { fn(); } catch (err) { app.log.error({ err }, 'background task failed'); } }, ms);
    t.unref();
    timers.push(t);
  };
  if (config.runWorkers) {
    ctx.queue.start();
    every(250, () => ctx.dispatch.expireOffers());
    every(2000, () => ctx.dispatch.sweepOfflineRiders());
    every(1000, () => ctx.locations.flush());
  }
  app.addHook('onClose', async () => {
    timers.forEach(clearInterval);
    ctx.queue.stop();
    try { ctx.locations.flush(); } catch (_) { /* db may already be closed */ }
    try { db.close(); } catch (_) { /* ignore */ }
  });

  return app;
}

module.exports = { createApp };
