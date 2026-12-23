#!/usr/bin/env node
'use strict';
// Load simulator: creates N orders and M moving riders against a running deployment and checks the dispatch
// invariants at the end (no order with two riders, no rider above capacity).
//
//   BASE_URL=http://localhost:3000 ORDERS=200 RIDERS=100 DURATION_S=60 node scripts/simulate.js
//
// Requires the target to run with ENABLE_EVAL=true (uses POST /api/eval/actors) and the default admin login.
const crypto = require('crypto');

const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const N_ORDERS = +(process.env.ORDERS || 200);
const N_RIDERS = +(process.env.RIDERS || 100);
const N_REST = +(process.env.RESTAURANTS || 10);
const N_CUST = +(process.env.CUSTOMERS || 20);
const DURATION_S = +(process.env.DURATION_S || 60);      // orders are spread over this window
const PING_S = +(process.env.PING_S || 5);               // rider ping interval (spec: every 5 s)
const SPEED_MPS = +(process.env.SPEED_MPS || 30);        // simulated rider speed (fast, so the run is short)
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const CENTER = { lat: 12.9716, lng: 77.5946 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, path, { token, body, headers } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* no body */ }
  return { status: res.status, json };
}
const dist = (a, b) => {
  const R = 6371008.8, rad = (d) => (d * Math.PI) / 180;
  const x = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};
function stepToward(pos, target, meters) {
  const d = dist(pos, target);
  if (d <= meters) return { ...target };
  const f = meters / d;
  return { lat: pos.lat + (target.lat - pos.lat) * f, lng: pos.lng + (target.lng - pos.lng) * f };
}
function signedWebhook(orderId, amount) {
  const raw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  return { raw, headers: { 'x-signature': `t=${t},v1=${v1}` } };
}
const pct = (arr, p) => (arr.length ? [...arr].sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor((p / 100) * arr.length))] : 0);

(async () => {
  console.log(`Simulating ${N_ORDERS} orders, ${N_RIDERS} riders against ${BASE}`);
  const setup = await api('POST', '/api/eval/actors', { body: { riders: N_RIDERS, restaurants: N_REST, customers: N_CUST, near: CENTER, rider_capacity: 2 } });
  if (setup.status !== 200) { console.error('Could not create actors (is ENABLE_EVAL=true?)', setup.status, setup.json); process.exit(2); }
  const { riders: rs, restaurants, customers } = setup.json;
  const admin = (await api('POST', '/api/auth/login', { body: { email: process.env.ADMIN_EMAIL || 'admin@tomato.test', password: process.env.ADMIN_PASSWORD || 'admin123' } })).json;
  if (!admin) { console.error('admin login failed'); process.exit(2); }

  const riders = rs.map((r) => ({ ...r, pos: { lat: CENTER.lat + (Math.random() - 0.5) * 0.02, lng: CENTER.lng + (Math.random() - 0.5) * 0.02 }, tasks: [], lastPing: 0 }));
  const stats = { placed: 0, delivered: 0, accepted: 0, acceptRejected: 0, errors: 0, ready: new Map(), assignLatencyMs: [], httpErrors: {} };
  const countErr = (what, r) => { stats.errors++; const k = `${what}:${r.status}`; stats.httpErrors[k] = (stats.httpErrors[k] || 0) + 1; };

  // ---- riders: one tick per second ---------------------------------------------------------------
  let running = true;
  async function riderTick(r, now) {
    // move toward the current target
    const task = r.tasks[0];
    if (task) {
      const target = task.phase === 'toRestaurant' ? task.pickup : task.drop;
      r.pos = stepToward(r.pos, target, SPEED_MPS);
      if (dist(r.pos, target) < 30) {
        if (task.phase === 'toRestaurant') {
          const s = await api('POST', `/api/orders/${task.orderId}/status`, { token: r.token, body: { status: 'PICKED_UP' } });
          if (s.status === 200) task.phase = 'toCustomer'; else countErr('pickup', s);
        } else {
          const s = await api('POST', `/api/orders/${task.orderId}/status`, { token: r.token, body: { status: 'DELIVERED' } });
          if (s.status === 200) { stats.delivered++; r.tasks.shift(); } else countErr('deliver', s);
        }
      }
    }
    if (now - r.lastPing >= PING_S * 1000) {
      r.lastPing = now;
      const p = await api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: r.pos });
      if (p.status !== 200) countErr('ping', p);
    }
    // look for offers (accept every offer: the server must keep us within capacity)
    const o = await api('GET', `/api/riders/${r.id}/offers`, { token: r.token });
    if (o.status !== 200) return countErr('offers', o);
    for (const offer of o.json.offers) {
      const a = await api('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, { token: r.token });
      if (a.status === 200) {
        if (!a.json.already_accepted) {
          stats.accepted++;
          const t0 = stats.ready.get(offer.order_id);
          if (t0) stats.assignLatencyMs.push(Date.now() - t0);
          r.tasks.push({ orderId: offer.order_id, pickup: offer.pickup, drop: offer.delivery, phase: 'toRestaurant' });
        }
      } else stats.acceptRejected++; // 409/410 are legitimate outcomes
    }
  }
  const riderLoop = (async () => {
    // spread the first pings so 100 riders do not all hit the server in the same millisecond
    for (const r of riders) { r.lastPing = Date.now() - Math.random() * PING_S * 1000; }
    await Promise.all(riders.map((r) => api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: r.pos })));
    while (running) {
      const t0 = Date.now();
      await Promise.all(riders.map((r) => riderTick(r, t0)));
      await sleep(Math.max(0, 1000 - (Date.now() - t0)));
    }
  })();

  // ---- orders ------------------------------------------------------------------------------------
  async function runOrder(i) {
    const customer = customers[i % customers.length], rest = restaurants[i % restaurants.length];
    const o = await api('POST', '/api/orders', { token: customer.token, headers: { 'idempotency-key': `sim-${Date.now()}-${i}` }, body: { restaurant_id: rest.id, items: [{ name: 'Thali', price: 150 + (i % 5) * 10, quantity: 1 + (i % 3) }] } });
    if (o.status !== 201) return countErr('place', o);
    stats.placed++;
    const w = signedWebhook(o.json.id, o.json.total);
    const p = await fetch(`${BASE}/api/payments/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', ...w.headers }, body: w.raw });
    if (p.status !== 200) return countErr('pay', { status: p.status });
    const a = await api('POST', `/api/orders/${o.json.id}/status`, { token: rest.token, body: { status: 'ACCEPTED' } });
    if (a.status !== 200) return countErr('accept', a);
    await sleep(2000 + Math.random() * 4000); // kitchen time
    stats.ready.set(o.json.id, Date.now());
    const rd = await api('POST', `/api/orders/${o.json.id}/status`, { token: rest.token, body: { status: 'READY' } });
    if (rd.status !== 200) countErr('ready', rd);
  }
  const started = Date.now();
  const placing = [];
  for (let i = 0; i < N_ORDERS; i++) {
    placing.push(runOrder(i));
    await sleep((DURATION_S * 1000) / N_ORDERS);
  }
  await Promise.all(placing);
  console.log(`All ${stats.placed} orders placed and ready after ${Math.round((Date.now() - started) / 1000)} s; waiting for deliveries...`);

  const deadline = Date.now() + 5 * 60_000;
  while (stats.delivered < stats.placed && Date.now() < deadline) {
    await sleep(2000);
    process.stdout.write(`\r delivered ${stats.delivered}/${stats.placed}   `);
  }
  running = false;
  await riderLoop;

  const inv = await api('GET', '/api/admin/invariants', { token: admin.token });
  const adminStats = await api('GET', '/api/admin/stats', { token: admin.token });
  console.log('\n--- result ---');
  console.log(`orders placed ${stats.placed}, delivered ${stats.delivered}, offers accepted ${stats.accepted}, accepts rejected (409/410) ${stats.acceptRejected}`);
  console.log(`assignment latency after READY: p50 ${pct(stats.assignLatencyMs, 50)} ms, p95 ${pct(stats.assignLatencyMs, 95)} ms, max ${pct(stats.assignLatencyMs, 100)} ms`);
  console.log('http errors:', stats.httpErrors);
  console.log('server stats:', JSON.stringify(adminStats.json));
  console.log('invariants:', JSON.stringify(inv.json));
  const ok = inv.json && inv.json.ok && stats.delivered === stats.placed;
  console.log(ok ? 'PASS: zero double assignment, nobody over capacity, all orders delivered' : 'FAIL');
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(2); });
