'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { boot, placePaidAccepted, makeReady, ping, sleep, until, NEAR, M } = require('./helpers');

const offersOf = async (env, rider) => (await env.call('GET', `/api/riders/${rider.id}/offers`, rider.token)).body.offers;
const accept = (env, rider, offer) => env.call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
const orderOf = async (env, id) => (await env.call('GET', `/api/orders/${id}`, env.admin)).body;
const invariants = async (env) => (await env.call('GET', '/api/admin/invariants', env.admin)).body;
const restaurantPos = (env) => env.ctx.db.prepare('SELECT lat, lng FROM users WHERE id = ?').get(env.actors.restaurants[0].id);

test('offers go to the NEAREST online rider first; accept assigns; full delivery flow frees capacity', async () => {
  const env = await boot({}, { riders: 3, restaurants: 1, customers: 1 });
  const r = restaurantPos(env);
  const [far, near, mid] = env.actors.riders;
  await ping(env, far, r.lat + 3000 * M, r.lng);
  await ping(env, near, r.lat + 200 * M, r.lng);
  await ping(env, mid, r.lat + 1500 * M, r.lng);

  const o = await placePaidAccepted(env, {});
  await makeReady(env, o);
  const offer = await until(async () => (await offersOf(env, near))[0]);
  assert.equal(offer.order_id, o.id);
  assert.equal((await offersOf(env, far)).length, 0);
  assert.equal((await offersOf(env, mid)).length, 0);

  // only the offered rider may accept
  assert.equal((await env.call('POST', `/api/riders/${near.id}/offers/${offer.offer_id}/accept`, far.token)).status, 403);
  assert.equal((await env.call('POST', `/api/riders/${far.id}/offers/${offer.offer_id}/accept`, far.token)).status, 404);
  const acc = await accept(env, near, offer);
  assert.equal(acc.status, 200);
  assert.equal((await accept(env, near, offer)).body.already_accepted, true); // idempotent retry
  assert.equal((await orderOf(env, o.id)).rider_id, near.id);

  // rider drives the order through to delivery
  const st = (token, status) => env.call('POST', `/api/orders/${o.id}/status`, token, { status });
  assert.equal((await st(far.token, 'PICKED_UP')).status, 403);        // not assigned to this rider
  assert.equal((await st(near.token, 'DELIVERED')).status, 409);       // must pick up first
  assert.equal((await st(near.token, 'PICKED_UP')).status, 200);
  assert.equal((await st(near.token, 'DELIVERED')).status, 200);
  assert.equal((await invariants(env)).ok, true);
  await env.app.close();
});

test('riders outside the radius or offline are never offered', async () => {
  const env = await boot({ dispatchRadiusM: 2000 }, { riders: 2, restaurants: 1, customers: 1 });
  const r = restaurantPos(env);
  const [outside, inside] = env.actors.riders;
  await ping(env, outside, r.lat + 4000 * M, r.lng);
  await ping(env, inside, r.lat + 1000 * M, r.lng);
  const o = await placePaidAccepted(env, {});
  await makeReady(env, o);
  await until(async () => (await offersOf(env, inside))[0]);
  assert.equal((await offersOf(env, outside)).length, 0);
  await env.app.close();
});

test('offer not accepted within TTL moves to the next rider; late accept gets 410', async () => {
  const env = await boot({ offerTtlMs: 400 }, { riders: 2, restaurants: 1, customers: 1 });
  const r = restaurantPos(env);
  const [first, second] = env.actors.riders;
  await ping(env, first, r.lat + 100 * M, r.lng);
  await ping(env, second, r.lat + 800 * M, r.lng);
  const o = await placePaidAccepted(env, {});
  await makeReady(env, o);

  const o1 = await until(async () => (await offersOf(env, first))[0]);
  assert.equal((await offersOf(env, second)).length, 0);
  const o2 = await until(async () => (await offersOf(env, second))[0], 3000);   // after the 400 ms TTL
  assert.equal(o2.order_id, o.id);

  const late = await accept(env, first, o1);
  assert.equal(late.status, 410);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  assert.equal((await orderOf(env, o.id)).rider_id, null);       // late accept did NOT assign
  assert.equal((await accept(env, second, o2)).status, 200);
  assert.equal((await orderOf(env, o.id)).rider_id, second.id);
  assert.equal((await invariants(env)).ok, true);
  await env.app.close();
});

test('the database itself refuses a second live offer for one order', async () => {
  const env = await boot({ offerTtlMs: 60_000 }, { riders: 2, restaurants: 1, customers: 1 });
  const r = restaurantPos(env);
  await ping(env, env.actors.riders[0], r.lat, r.lng);
  const o = await placePaidAccepted(env, {});
  await makeReady(env, o);
  await until(async () => (await offersOf(env, env.actors.riders[0]))[0]);
  assert.throws(() => env.ctx.db.prepare(`INSERT INTO offers (id, order_id, rider_id, status, created_at, expires_at) VALUES (?,?,?,?,?,?)`)
    .run(crypto.randomUUID(), o.id, env.actors.riders[1].id, 'PENDING', Date.now(), Date.now() + 1000), /UNIQUE/);
  await env.app.close();
});

test('capacity is enforced at accept time even if offers were over-issued', async () => {
  const env = await boot({ offerTtlMs: 60_000, runWorkers: false }, { riders: 1, restaurants: 1, customers: 1 });
  const rider = env.actors.riders[0];
  const o1 = await placePaidAccepted(env, {}); await makeReady(env, o1);
  const o2 = await placePaidAccepted(env, {}); await makeReady(env, o2);
  env.ctx.db.exec('UPDATE users SET capacity = 1 WHERE role = \'rider\'');
  await sleep(50); // let the queue issue its own offers, then discard them so we can inject over-issued ones
  env.ctx.db.exec("UPDATE offers SET status = 'CANCELLED' WHERE status = 'PENDING'");
  const now = Date.now();
  const mk = (orderId) => { const id = crypto.randomUUID(); env.ctx.db.prepare(`INSERT INTO offers (id, order_id, rider_id, status, created_at, expires_at) VALUES (?,?,?,?,?,?)`).run(id, orderId, rider.id, 'PENDING', now, now + 60_000); return { offer_id: id }; };
  const a = mk(o1.id), b = mk(o2.id);
  const results = await Promise.all([accept(env, rider, a), accept(env, rider, b)]);
  assert.deepEqual(results.map((x) => x.status).sort(), [200, 409]);
  assert.ok(results.some((x) => x.body.error && x.body.error.code === 'RIDER_AT_CAPACITY'));
  assert.equal((await invariants(env)).ok, true);
  await env.app.close();
});

test('RACE: 40 orders, 10 riders (capacity 2), everyone accepts in parallel => no double assignment, no overload', async () => {
  const env = await boot({ offerTtlMs: 30_000 }, { riders: 10, restaurants: 2, customers: 4 });
  const r = restaurantPos(env);
  await Promise.all(env.actors.riders.map((rd, i) => ping(env, rd, r.lat + (i * 150) * M, r.lng + (i % 3) * 100 * M)));
  const orders = [];
  for (let i = 0; i < 40; i++) {
    const o = await placePaidAccepted(env, { customer: i % 4, restaurant: i % 2 });
    orders.push(o);
  }
  await Promise.all(orders.map((o, i) => makeReady(env, o, i % 2)));

  // every rider keeps polling and accepting concurrently
  const deadline = Date.now() + 4000;
  const accepted = new Map();
  await Promise.all(env.actors.riders.map(async (rd) => {
    while (Date.now() < deadline) {
      const offers = await offersOf(env, rd);
      // try each offer twice in parallel to provoke races
      await Promise.all(offers.flatMap((of) => [accept(env, rd, of), accept(env, rd, of)]));
      for (const of of offers) accepted.set(of.order_id, rd.id);
      await sleep(10);
    }
  }));

  const inv = await invariants(env);
  assert.equal(inv.ok, true, JSON.stringify(inv));
  const rows = env.ctx.db.prepare("SELECT rider_id, COUNT(*) AS n FROM orders WHERE rider_id IS NOT NULL GROUP BY rider_id").all();
  assert.ok(rows.every((x) => x.n <= 2), 'a rider holds more than 2 orders');
  const assigned = rows.reduce((s, x) => s + x.n, 0);
  assert.equal(assigned, 20, 'exactly capacity (10 x 2) orders should be assigned');
  const dup = env.ctx.db.prepare("SELECT order_id FROM offers WHERE status='ACCEPTED' GROUP BY order_id HAVING COUNT(*)>1").all();
  assert.equal(dup.length, 0);
  await env.app.close();
});

test('rider silent for 60 s goes offline: not offered, and a pending offer is withdrawn immediately', async () => {
  const env = await boot({ fakeClock: true, offerTtlMs: 600_000 }, { riders: 2, restaurants: 1, customers: 1 });
  const r = restaurantPos(env);
  const [a, b] = env.actors.riders;
  await ping(env, a, r.lat + 100 * M, r.lng);
  await ping(env, b, r.lat + 900 * M, r.lng);
  const o = await placePaidAccepted(env, {});
  await makeReady(env, o);
  await until(async () => (await offersOf(env, a))[0]);

  env.clock.advance(61_000);             // a and b both silent...
  await ping(env, b, r.lat + 900 * M, r.lng); // ...but b pings again
  env.ctx.dispatch.sweepOfflineRiders();
  assert.equal(env.ctx.locations.isOnline(a.id), false);
  assert.equal(env.ctx.locations.isOnline(b.id), true);
  assert.equal((await offersOf(env, a)).length, 0);                      // withdrawn
  const ob = await until(async () => (await offersOf(env, b))[0]);       // re-offered to the online rider
  assert.equal(ob.order_id, o.id);
  await env.app.close();
});

test('no rider nearby: order waits, and a rider that appears later gets it', async () => {
  const env = await boot({}, { riders: 1, restaurants: 1, customers: 1 });
  const r = restaurantPos(env);
  env.ctx.locations.sweepOffline();
  const rider = env.actors.riders[0];
  await ping(env, rider, r.lat + 50_000 * M, r.lng); // 50 km away: outside radius
  const o = await placePaidAccepted(env, {});
  await makeReady(env, o);
  await sleep(350);
  assert.equal((await offersOf(env, rider)).length, 0);
  assert.ok(env.ctx.orders.events(o.id).some((e) => e.type === 'NO_RIDER_AVAILABLE'));
  await ping(env, rider, r.lat + 300 * M, r.lng);
  await until(async () => (await offersOf(env, rider))[0], 2000);
  await env.app.close();
});

test('cancelling an order withdraws its offer', async () => {
  const env = await boot({}, { riders: 1, restaurants: 1, customers: 1 });
  const r = restaurantPos(env);
  const rider = env.actors.riders[0];
  await ping(env, rider, r.lat, r.lng);
  const o = await placePaidAccepted(env, {});
  await makeReady(env, o);
  const offer = await until(async () => (await offersOf(env, rider))[0]);
  await env.call('POST', `/api/orders/${o.id}/status`, env.admin, { status: 'CANCELLED' });
  assert.equal((await offersOf(env, rider)).length, 0);
  assert.equal((await accept(env, rider, offer)).status, 409);
  await env.app.close();
});

test('location pings are validated, owned by the rider, and persisted in batches', async () => {
  const env = await boot({}, { riders: 2, restaurants: 0, customers: 0 });
  const [a, b] = env.actors.riders;
  assert.equal((await env.call('POST', `/api/riders/${a.id}/location`, a.token, { lat: 95, lng: 10 })).status, 400);
  assert.equal((await env.call('POST', `/api/riders/${a.id}/location`, a.token, { lat: 'x', lng: 10 })).status, 400);
  assert.equal((await env.call('POST', `/api/riders/${a.id}/location`, b.token, { lat: 12, lng: 77 })).status, 403);
  for (let i = 0; i < 1000; i++) await ping(env, a, 12.9 + i * 1e-6, 77.5);
  assert.equal(env.ctx.locations.flush(), 2);          // 1000 pings => 1 write per rider
  const row = env.ctx.db.prepare('SELECT lat FROM rider_locations WHERE rider_id = ?').get(a.id);
  assert.ok(Math.abs(row.lat - (12.9 + 999e-6)) < 1e-9);
  await env.app.close();
});

test('a freed slot is used immediately: waiting order is offered right after the previous delivery', async () => {
  const env = await boot({ dispatchRetryMs: 10_000 }, { riders: 1, restaurants: 1, customers: 1, });
  const r = restaurantPos(env);
  const rider = env.actors.riders[0];
  env.ctx.db.exec("UPDATE users SET capacity = 1 WHERE role = 'rider'");
  await ping(env, rider, r.lat, r.lng);
  const o1 = await placePaidAccepted(env, {}); await makeReady(env, o1);
  const o2 = await placePaidAccepted(env, {}); await makeReady(env, o2);
  const first = await until(async () => (await offersOf(env, rider))[0]);
  await accept(env, rider, first);
  await sleep(200);
  assert.equal((await offersOf(env, rider)).length, 0);                // at capacity: the second order waits
  const t0 = Date.now();
  await env.call('POST', `/api/orders/${first.order_id}/status`, rider.token, { status: 'PICKED_UP' });
  await env.call('POST', `/api/orders/${first.order_id}/status`, rider.token, { status: 'DELIVERED' });
  const second = await until(async () => (await offersOf(env, rider))[0], 2000);
  assert.ok(Date.now() - t0 < 1500, 'should not wait for the 10 s retry timer');
  assert.notEqual(second.order_id, first.order_id);
  await env.app.close();
});
