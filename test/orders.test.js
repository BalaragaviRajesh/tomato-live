'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { boot, placeOrder, pay, webhook, placePaidAccepted, makeReady, SECRET } = require('./helpers');

test('error format is consistent (401, 400, 404)', async () => {
  const env = await boot();
  const noAuth = await env.call('POST', '/api/orders', null, {}, { 'idempotency-key': 'x' });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.body.error.code, 'UNAUTHENTICATED');
  assert.ok(noAuth.body.error.request_id);
  const bad = await env.call('POST', '/api/orders', env.actors.customers[0].token, { restaurant_id: env.actors.restaurants[0].id, items: [{ name: 'x', price: -5 }] }, { 'idempotency-key': 'neg' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
  assert.ok(Array.isArray(bad.body.error.details));
  const missing = await env.call('GET', '/api/orders/does-not-exist', env.admin);
  assert.equal(missing.status, 404);
  assert.deepEqual(Object.keys(missing.body), ['error']);
  const route = await env.call('GET', '/nope', null);
  assert.equal(route.status, 404);
  await env.app.close();
});

test('roles: wrong role gets 403, other customers cannot read my order', async () => {
  const env = await boot();
  const o = await placeOrder(env);
  const riderTry = await env.call('POST', '/api/orders', env.actors.riders[0].token, {}, { 'idempotency-key': 'r' });
  assert.equal(riderTry.status, 403);
  const other = await env.call('GET', `/api/orders/${o.id}`, env.actors.customers[1].token);
  assert.equal(other.status, 403);
  const mine = await env.call('GET', `/api/orders/${o.id}`, env.actors.customers[0].token);
  assert.equal(mine.status, 200);
  assert.equal(mine.body.id, o.id);
  assert.equal(mine.body.status, 'PLACED');
  assert.equal(mine.body.total, 400);
  await env.app.close();
});

test('register + login + JWT tampering', async () => {
  const env = await boot();
  const reg = await env.call('POST', '/api/auth/register', null, { role: 'customer', name: 'Asha', email: 'asha@x.com', password: 'secret1' });
  assert.equal(reg.status, 201);
  const dup = await env.call('POST', '/api/auth/register', null, { role: 'customer', name: 'Asha', email: 'asha@x.com', password: 'secret1' });
  assert.equal(dup.status, 409);
  const adminReg = await env.call('POST', '/api/auth/register', null, { role: 'admin', name: 'x', email: 'a@b.co', password: 'secret1' });
  assert.equal(adminReg.status, 400);
  const login = await env.call('POST', '/api/auth/login', null, { email: 'asha@x.com', password: 'secret1' });
  assert.equal(login.status, 200);
  const wrong = await env.call('POST', '/api/auth/login', null, { email: 'asha@x.com', password: 'nope' });
  assert.equal(wrong.status, 401);
  const parts = login.body.token.split('.');
  const forged = [parts[0], Buffer.from(JSON.stringify({ sub: 'x', role: 'admin', exp: 9999999999 })).toString('base64url'), parts[2]].join('.');
  assert.equal((await env.call('GET', '/api/orders', forged)).status, 401);
  await env.app.close();
});

test('order creation is idempotent (sequential and concurrent)', async () => {
  const env = await boot();
  const body = { restaurant_id: env.actors.restaurants[0].id, items: [{ name: 'Dosa', price: 80, quantity: 1 }] };
  const tok = env.actors.customers[0].token;
  const a = await env.call('POST', '/api/orders', tok, body, { 'idempotency-key': 'same' });
  const b = await env.call('POST', '/api/orders', tok, body, { 'idempotency-key': 'same' });
  assert.equal(a.status, 201); assert.equal(b.status, 200);
  assert.equal(a.body.id, b.body.id);
  const diff = await env.call('POST', '/api/orders', tok, { ...body, items: [{ name: 'Dosa', price: 99, quantity: 1 }] }, { 'idempotency-key': 'same' });
  assert.equal(diff.status, 422); assert.equal(diff.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
  const none = await env.call('POST', '/api/orders', tok, body);
  assert.equal(none.status, 400);
  // 25 parallel requests with one key => exactly one order
  const rs = await Promise.all(Array.from({ length: 25 }, () => env.call('POST', '/api/orders', tok, body, { 'idempotency-key': 'burst' })));
  assert.equal(new Set(rs.map((r) => r.body.id)).size, 1);
  assert.equal(rs.filter((r) => r.status === 201).length, 1);
  const n = env.ctx.db.prepare("SELECT COUNT(*) AS n FROM orders WHERE idem_key IN ('same','burst')").get().n;
  assert.equal(n, 2);
  await env.app.close();
});

test('state machine: only legal transitions, payment gate, cancellation rules', async () => {
  const env = await boot();
  const rest = env.actors.restaurants[0].token, cust = env.actors.customers[0].token;
  const st = (id, t, status) => env.call('POST', `/api/orders/${id}/status`, t, { status });

  const o = await placeOrder(env);
  assert.equal((await st(o.id, rest, 'READY')).status, 409);              // skip
  assert.equal((await st(o.id, env.admin, 'DELIVERED')).status, 409);     // skip
  assert.equal((await st(o.id, rest, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED'); // unpaid
  assert.equal((await st(o.id, cust, 'READY')).status, 403);              // wrong role
  assert.equal((await st(o.id, rest, 'BOGUS')).status, 400);              // invalid value
  assert.equal((await st(o.id, env.actors.riders[0].token, 'PICKED_UP')).status, 403); // not assigned

  assert.equal((await pay(env, o)).statusCode, 200);
  assert.equal((await st(o.id, rest, 'ACCEPTED')).status, 200);
  assert.equal((await st(o.id, rest, 'ACCEPTED')).status, 409);           // no repeat
  assert.equal((await st(o.id, rest, 'PICKED_UP')).status, 403);          // restaurant cannot pick up
  assert.equal((await st(o.id, rest, 'READY')).status, 200);
  const back = await st(o.id, rest, 'ACCEPTED');                          // backwards
  assert.equal(back.status, 409); assert.equal(back.body.error.code, 'ILLEGAL_TRANSITION');
  assert.equal((await st(o.id, cust, 'CANCELLED')).status, 409);          // customer cannot cancel READY
  assert.equal((await st(o.id, env.admin, 'CANCELLED')).status, 200);     // admin can
  assert.equal((await st(o.id, env.admin, 'READY')).status, 409);         // terminal

  const o2 = await placeOrder(env);
  assert.equal((await st(o2.id, cust, 'CANCELLED')).status, 200);         // customer cancels PLACED
  const o3 = await placeOrder(env, { customer: 1 });
  assert.equal((await st(o3.id, cust, 'CANCELLED')).status, 403);         // not their order
  await env.app.close();
});

test('payment webhook: forged, tampered, stale, replayed, mismatched', async () => {
  const env = await boot();
  const o = await placeOrder(env);
  const send = (raw, sig) => env.app.inject({ method: 'POST', url: '/api/payments/webhook', payload: raw, headers: { 'content-type': 'application/json', ...(sig ? { 'x-signature': sig } : {}) } });
  const t = Math.floor(Date.now() / 1000);

  assert.equal((await send('{"id":"e0"}')).statusCode, 401);                                   // no signature
  const forged = await webhook(env, { orderId: o.id, amount: o.total, secret: 'whsec_wrong' });
  assert.equal(forged.statusCode, 401);                                                         // wrong secret
  const raw = JSON.stringify({ id: 'evt_t', type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const goodSig = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  assert.equal((await send(raw.replace('400', '1'), `t=${t},v1=${goodSig}`)).statusCode, 401);  // body tampered
  assert.equal((await webhook(env, { orderId: o.id, amount: o.total, t: t - 3600 })).statusCode, 401); // stale
  assert.equal((await env.call('GET', `/api/orders/${o.id}`, env.admin)).body.payment_status, 'PENDING');

  assert.equal((await webhook(env, { orderId: o.id, amount: 1 })).statusCode, 422);             // wrong amount
  const ok = await webhook(env, { id: 'evt_ok', orderId: o.id, amount: o.total });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().payment_status, 'PAID');
  const replay = await webhook(env, { id: 'evt_ok', orderId: o.id, amount: o.total });          // replay, valid signature
  assert.equal(replay.statusCode, 200); assert.equal(replay.json().duplicate, true);
  const events = env.ctx.db.prepare("SELECT COUNT(*) AS n FROM order_events WHERE order_id=? AND type='PAYMENT_SUCCEEDED'").get(o.id).n;
  assert.equal(events, 1);
  assert.equal((await webhook(env, { orderId: 'unknown', amount: 5 })).statusCode, 404);
  await env.app.close();
});

test('AUTO_ACCEPT_ON_PAYMENT moves PLACED to ACCEPTED', async () => {
  const env = await boot({ autoAcceptOnPayment: true });
  const o = await placeOrder(env);
  await pay(env, o);
  assert.equal((await env.call('GET', `/api/orders/${o.id}`, env.admin)).body.status, 'ACCEPTED');
  await env.app.close();
});
