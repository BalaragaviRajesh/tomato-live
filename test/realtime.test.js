'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { boot, placeOrder, pay, placePaidAccepted, makeReady, ping, sleep, until, M } = require('./helpers');

const offersOf = async (env, rider) => (await env.call('GET', `/api/riders/${rider.id}/offers`, rider.token)).body.offers;
const restaurantPos = (env) => env.ctx.db.prepare('SELECT lat, lng FROM users WHERE id = ?').get(env.actors.restaurants[0].id);

// tiny SSE client
function sse(url, token) {
  const events = [];
  let buf = '';
  const req = http.get(`${url}?token=${token}`, { headers: { accept: 'text/event-stream' } }, (res) => {
    req.status = res.statusCode;
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(block), data = /^data: (.*)$/m.exec(block);
        if (ev && data) events.push({ event: ev[1], data: JSON.parse(data[1]) });
      }
    });
  });
  req.on('error', () => {});
  return { events, close: () => req.destroy(), req };
}

test('SSE tracking: snapshot, status events, rider location + ETA that shrinks as the rider approaches', async () => {
  const env = await boot({}, { riders: 1, restaurants: 1, customers: 2 });
  await env.app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${env.app.server.address().port}`;
  const r = restaurantPos(env);
  const rider = env.actors.riders[0];
  await ping(env, rider, r.lat + 100 * M, r.lng);

  const o = await placePaidAccepted(env, {});
  const stream = sse(`${base}/api/orders/${o.id}/track`, env.actors.customers[0].token);
  const stranger = sse(`${base}/api/orders/${o.id}/track`, env.actors.customers[1].token);
  const unauth = sse(`${base}/api/orders/${o.id}/track`, 'garbage');

  await until(() => stream.events.length >= 1);
  assert.equal(stream.events[0].event, 'snapshot');
  assert.equal(stream.events[0].data.status, 'ACCEPTED');
  assert.equal(typeof stream.events[0].data.eta_seconds, 'number');
  await sleep(50);
  assert.equal(stranger.req.status, 403);
  assert.equal(unauth.req.status, 401);

  await makeReady(env, o);
  const offer = await until(async () => (await offersOf(env, rider))[0]);
  await env.call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
  await until(() => stream.events.some((e) => e.data.type === 'status' && e.data.rider_id === rider.id));

  // rider drives from restaurant towards the customer
  await env.call('POST', `/api/orders/${o.id}/status`, rider.token, { status: 'PICKED_UP' });
  const dest = env.ctx.orders.getRow(o.id);
  const etas = [];
  for (let i = 0; i <= 4; i++) {
    const f = i / 5; // 0, .2, .4, .6, .8 of the way
    await ping(env, rider, dest.pickup_lat + (dest.drop_lat - dest.pickup_lat) * f, dest.pickup_lng + (dest.drop_lng - dest.pickup_lng) * f);
    await until(() => stream.events.filter((e) => e.event === 'location').length >= etas.length + 1);
    etas.push(stream.events.filter((e) => e.event === 'location').pop().data.eta_seconds);
  }
  for (let i = 1; i < etas.length; i++) assert.ok(etas[i] <= etas[i - 1], `ETA should not grow: ${etas}`);
  assert.ok(etas[0] > 0);
  const loc = stream.events.filter((e) => e.event === 'location').pop().data;
  assert.ok(loc.rider_location.lat);

  await env.call('POST', `/api/orders/${o.id}/status`, rider.token, { status: 'DELIVERED' });
  await until(() => stream.events.some((e) => e.data.status === 'DELIVERED'));
  stream.close(); stranger.close(); unauth.close();
  await env.app.close();
});

test('AI support: grounded answers, no invented status, access control', async () => {
  const env = await boot({ fakeClock: true }, { riders: 1, restaurants: 1, customers: 2 });
  const ask = (token, question, order_id) => env.call('POST', '/api/support/ask', token, { question, order_id });
  const me = env.actors.customers[0].token;
  const r = restaurantPos(env);
  const rider = env.actors.riders[0];

  // no orders at all
  const none = await ask(me, 'where is my order?');
  assert.equal(none.status, 200);
  assert.match(none.body.answer, /could not find any orders/i);

  const o = await placeOrder(env);
  const placed = await ask(me, 'Where is my order?');
  assert.equal(placed.body.order_id, o.id);
  assert.match(placed.body.answer, /payment has not been confirmed/i);
  assert.ok(placed.body.tool_calls.some((c) => c.name === 'get_order_status'));
  assert.ok(placed.body.grounded);

  await pay(env, o);
  await env.call('POST', `/api/orders/${o.id}/status`, env.actors.restaurants[0].token, { status: 'ACCEPTED' });
  assert.match((await ask(me, 'status of my order', o.id)).body.answer, /preparing/i);

  await ping(env, rider, r.lat + 500 * M, r.lng);
  await makeReady(env, o);
  const offer = await until(async () => (await offersOf(env, rider))[0]);
  await env.call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
  const withRider = await ask(me, 'where is my order', o.id);
  assert.match(withRider.body.answer, /rider/i);
  assert.ok(withRider.body.tool_calls.some((c) => c.name === 'get_rider_location'));

  // not late yet
  assert.match((await ask(me, 'why is it late?', o.id)).body.answer, /do not see a delay/i);
  // restaurant took 30 minutes => classified and explained from stored timestamps
  const row = env.ctx.db.prepare('SELECT accepted_at FROM orders WHERE id=?').get(o.id);
  env.ctx.db.prepare('UPDATE orders SET accepted_at = ? WHERE id = ?').run(row.accepted_at - 30 * 60_000, o.id);
  const late = await ask(me, 'why is my order so late?', o.id);
  assert.match(late.body.answer, /running late/i);
  assert.equal(late.body.delay.primary_reason, 'RESTAURANT_SLOW');
  const ops = await env.call('GET', '/api/admin/delays', env.admin);
  assert.equal(ops.status, 200);
  assert.equal(ops.body.by_primary_reason.RESTAURANT_SLOW, 1);
  assert.equal((await env.call('GET', '/api/admin/delays', me)).status, 403);

  // never invent: unknown order, someone else's order, off-topic
  assert.match((await ask(me, 'where is my order?', 'made-up-id')).body.answer, /could not look up/i);
  assert.match((await ask(env.actors.customers[1].token, 'where is my order?', o.id)).body.answer, /do not have access/i);
  assert.equal((await ask(me, 'tell me a joke')).body.intent, 'UNKNOWN');
  assert.equal((await env.call('POST', '/api/support/ask', me, {})).status, 400);
  assert.equal((await env.call('POST', '/api/support/ask', null, { question: 'hi' })).status, 401);

  // cancelled orders are reported as cancelled, never as "on the way"
  const c = await placeOrder(env, { customer: 1 });
  await env.call('POST', `/api/orders/${c.id}/status`, env.actors.customers[1].token, { status: 'CANCELLED', reason: 'changed mind' });
  assert.match((await ask(env.actors.customers[1].token, 'where is my order?', c.id)).body.answer, /cancelled: changed mind/i);
  await env.app.close();
});

test('rate limiting returns 429 in the standard error format', async () => {
  const env = await boot({ rateLimitPerMin: 5 });
  const t = env.actors.customers[0].token;
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await env.call('GET', '/api/orders', t)).status);
  assert.deepEqual(codes.slice(0, 5), [200, 200, 200, 200, 200]);
  assert.equal(codes[5], 429);
  const r = await env.call('GET', '/api/orders', t);
  assert.equal(r.body.error.code, 'RATE_LIMITED');
  assert.ok(r.headers['retry-after']);
  await env.app.close();
});

test('OpenAPI docs are served at /docs', async () => {
  const env = await boot();
  const ui = await env.app.inject({ method: 'GET', url: '/docs' });
  assert.ok([200, 302].includes(ui.statusCode));
  const spec = (await env.app.inject({ method: 'GET', url: '/docs/json' })).json();
  for (const p of ['/api/orders', '/api/orders/{id}/status', '/api/riders/{id}/location', '/api/riders/{id}/offers/{offerId}/accept', '/api/orders/{id}', '/api/orders/{id}/track', '/api/payments/webhook', '/api/support/ask']) {
    assert.ok(spec.paths[p], `missing ${p}`);
  }
  await env.app.close();
});

test('demo UI: /app is served and the one-click flow works through the mock payment provider', async () => {
  const env = await boot({}, { riders: 0, restaurants: 0, customers: 0 });
  const page = await env.app.inject({ method: 'GET', url: '/app' });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.body, /Run full demo/);

  const login = async (email, password) => (await env.call('POST', '/api/auth/login', null, { email, password })).body;
  const cust = await login('customer@tomato.test', 'customer123');
  const rest = await login('restaurant@tomato.test', 'restaurant123');
  const rider = await login('rider@tomato.test', 'rider123');

  await env.call('POST', `/api/riders/${rider.user.id}/location`, rider.token, { lat: rest.user.lat + 0.0013, lng: rest.user.lng });
  const o = (await env.call('POST', '/api/orders', cust.token, { restaurant_id: rest.user.id, items: [{ name: 'Thali', price: 150, quantity: 2 }] }, { 'Idempotency-Key': 'ui-1' })).body;
  assert.equal((await env.call('POST', `/api/orders/${o.id}/status`, rest.token, { status: 'ACCEPTED' })).status, 409);
  const paid = await env.call('POST', `/api/dev/orders/${o.id}/pay`, cust.token);
  assert.equal(paid.status, 200); assert.equal(paid.body.payment_status, 'PAID');
  assert.equal((await env.call('POST', `/api/orders/${o.id}/status`, rest.token, { status: 'ACCEPTED' })).status, 200);
  assert.equal((await env.call('POST', `/api/orders/${o.id}/status`, rest.token, { status: 'READY' })).status, 200);
  const offer = await until(async () => (await env.call('GET', `/api/riders/${rider.user.id}/offers`, rider.token)).body.offers[0]);
  assert.equal((await env.call('POST', `/api/riders/${rider.user.id}/offers/${offer.offer_id}/accept`, rider.token)).status, 200);
  assert.equal((await env.call('POST', `/api/orders/${o.id}/status`, rider.token, { status: 'PICKED_UP' })).status, 200);
  assert.equal((await env.call('POST', `/api/orders/${o.id}/status`, rider.token, { status: 'DELIVERED' })).body.status, 'DELIVERED');
  await env.app.close();

  const off = await boot({ enableEval: false }, { riders: 0, restaurants: 0, customers: 0 });
  const c2 = (await off.call('POST', '/api/auth/login', null, { email: 'customer@tomato.test', password: 'customer123' })).body;
  assert.equal((await off.call('POST', '/api/dev/orders/x/pay', c2.token)).status, 404); // disabled in production
  await off.app.close();
});
