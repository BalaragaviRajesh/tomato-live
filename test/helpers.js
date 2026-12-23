'use strict';
const crypto = require('crypto');
const { createApp } = require('../src/app');
const { sign } = require('../src/payments');

const NEAR = { lat: 12.9716, lng: 77.5946 };
const SECRET = 'whsec_aiopen_r2_test';

async function boot(overrides = {}, actors = { riders: 3, restaurants: 1, customers: 2 }) {
  const clock = overrides.clock || { t: Date.now(), now() { return this.t; }, advance(ms) { this.t += ms; } };
  // Fake clock only when the test asks for it; otherwise real time.
  const realClock = { now: () => Date.now() };
  const app = await createApp({
    dbPath: ':memory:', logLevel: 'silent', enableEval: true, rateLimitPerMin: 0,
    dispatchRetryMs: 100, offerTtlMs: 30_000, clock: overrides.fakeClock ? clock : realClock, ...overrides,
  });
  const a = (await app.inject({ method: 'POST', url: '/api/eval/actors', payload: { ...actors, near: NEAR, rider_capacity: overrides.riderCapacity || 2 } })).json();
  const admin = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@tomato.test', password: 'admin123' } })).json().token;
  const call = async (method, url, token, payload, headers = {}) => {
    const res = await app.inject({ method, url, payload, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
    let body; try { body = res.json(); } catch { body = res.body; }
    return { status: res.statusCode, body, headers: res.headers };
  };
  return { app, clock, actors: a, admin, call, ctx: app.ctx };
}

let n = 0;
async function placeOrder(env, { customer = 0, restaurant = 0, items = [{ name: 'Biryani', price: 200, quantity: 2 }], key } = {}) {
  const r = await env.call('POST', '/api/orders', env.actors.customers[customer].token,
    { restaurant_id: env.actors.restaurants[restaurant].id, items }, { 'idempotency-key': key || `k-${++n}-${Date.now()}` });
  if (r.status !== 201) throw new Error(`placeOrder failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

function webhook(env, { id, orderId, amount, secret = SECRET, t, type = 'payment.succeeded', body }) {
  const raw = body || JSON.stringify({ id: id || `evt_${crypto.randomUUID()}`, type, data: { order_id: orderId, amount } });
  const ts = t ?? Math.floor(env.ctx.clock.now() / 1000);
  return env.app.inject({ method: 'POST', url: '/api/payments/webhook', payload: raw, headers: { 'content-type': 'application/json', 'x-signature': `t=${ts},v1=${sign(secret, ts, raw)}` } });
}

const pay = (env, order) => webhook(env, { orderId: order.id, amount: order.total });

// order: PLACED -> paid -> ACCEPTED
async function placePaidAccepted(env, opts) {
  const o = await placeOrder(env, opts);
  await pay(env, o);
  const r = await env.call('POST', `/api/orders/${o.id}/status`, env.actors.restaurants[opts?.restaurant || 0].token, { status: 'ACCEPTED' });
  if (r.status !== 200) throw new Error('accept failed ' + JSON.stringify(r.body));
  return o;
}

async function makeReady(env, o, restaurant = 0) {
  const r = await env.call('POST', `/api/orders/${o.id}/status`, env.actors.restaurants[restaurant].token, { status: 'READY' });
  if (r.status !== 200) throw new Error('ready failed ' + JSON.stringify(r.body));
}

const ping = (env, rider, lat, lng) => env.call('POST', `/api/riders/${rider.id}/location`, rider.token, { lat, lng });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 3000, stepMs = 25) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('until() timed out');
    await sleep(stepMs);
  }
}
// degrees of latitude per metre (about)
const M = 1 / 111_320;

module.exports = { boot, placeOrder, pay, webhook, placePaidAccepted, makeReady, ping, sleep, until, NEAR, M, SECRET };
