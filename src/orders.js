'use strict';
const crypto = require('crypto');
const { AppError, bad, notFound, forbidden, conflict } = require('./errors');
const { validLat, validLng } = require('./geo');
const { computeEta } = require('./eta');

// ---- State machine -----------------------------------------------------------------------------------
// PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED, plus CANCELLED from PLACED/ACCEPTED/READY.
const TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};
const STATUSES = Object.keys(TRANSITIONS);
// Which roles may ever request which target status (admin may request any legal transition).
const ROLE_TARGETS = {
  restaurant: ['ACCEPTED', 'READY', 'CANCELLED'],
  rider: ['PICKED_UP', 'DELIVERED'],
  customer: ['CANCELLED'],
  admin: STATUSES,
};
const TIMESTAMP_COL = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at' };
const ACTIVE_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'];

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const round2 = (n) => Math.round(n * 100) / 100;
const toNum = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);

// Accepts {lat,lng} / {latitude,longitude} / {lat,lon}. Returns null if absent, throws if present but invalid.
function point(o) {
  if (!o || typeof o !== 'object') return null;
  const rawLat = o.lat ?? o.latitude;
  const rawLng = o.lng ?? o.lon ?? o.long ?? o.longitude;
  if (rawLat === undefined || rawLng === undefined) return null;
  const lat = toNum(rawLat), lng = toNum(rawLng);
  if (!validLat(lat) || !validLng(lng)) throw bad('Invalid coordinates', [{ field: 'delivery', message: 'lat must be -90..90 and lng -180..180' }]);
  return { lat, lng };
}

function parseOrderBody(body, customer) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Body must be a JSON object');
  const restaurantId = body.restaurant_id ?? body.restaurantId ?? (body.restaurant && body.restaurant.id);
  if (typeof restaurantId !== 'string' || !restaurantId) throw bad('restaurant_id is required', [{ field: 'restaurant_id', message: 'required string' }]);

  let drop = null;
  for (const c of [body.delivery, body.delivery_location, body.delivery_address, body.dropoff, body.drop, body.destination, body.customer_location, body.location, body.address, body]) {
    drop = point(c);
    if (drop) break;
  }
  if (!drop && customer.lat != null) drop = { lat: customer.lat, lng: customer.lng }; // fall back to the customer's saved location
  if (!drop) throw bad('Delivery location is required', [{ field: 'delivery', message: 'provide {lat,lng}' }]);

  let items = [];
  let total = null;
  if (body.items !== undefined) {
    if (!Array.isArray(body.items)) throw bad('items must be an array', [{ field: 'items', message: 'array expected' }]);
    items = body.items.map((it, i) => {
      if (!it || typeof it !== 'object') throw bad(`items[${i}] must be an object`, [{ field: `items[${i}]`, message: 'object expected' }]);
      const name = it.name ?? it.title ?? it.item ?? `item-${i + 1}`;
      const price = toNum(it.price ?? it.unit_price);
      const quantity = toNum(it.quantity ?? it.qty ?? 1);
      if (typeof name !== 'string' || !name.trim()) throw bad(`items[${i}].name must be a string`, [{ field: `items[${i}].name`, message: 'string expected' }]);
      if (!(price >= 0)) throw bad(`items[${i}].price must be a number >= 0`, [{ field: `items[${i}].price`, message: 'number >= 0 expected' }]);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) throw bad(`items[${i}].quantity must be an integer 1..100`, [{ field: `items[${i}].quantity`, message: 'integer 1..100 expected' }]);
      return { name: name.trim(), price, quantity };
    });
  }
  if (items.length) {
    total = round2(items.reduce((s, it) => s + it.price * it.quantity, 0));
  } else {
    total = toNum(body.total ?? body.amount ?? body.total_amount);
    if (!(total > 0)) throw bad('Provide items[] or a positive total', [{ field: 'items', message: 'required' }]);
    total = round2(total);
  }
  if (total <= 0) throw bad('Order total must be positive');
  return { restaurantId, items, drop, total };
}

function createOrderService(ctx) {
  const { stmt, tx, clock, config } = ctx;
  const getRow = (id) => stmt('SELECT * FROM orders WHERE id = ?').get(id);

  function recordEvent(orderId, type, data) {
    stmt('INSERT INTO order_events (order_id, type, data_json, ts) VALUES (?,?,?,?)')
      .run(orderId, type, data ? JSON.stringify(data) : null, clock.now());
  }

  // Public JSON shape of an order (always includes id, status, total).
  function view(o) {
    const loc = o.rider_id ? ctx.locations.get(o.rider_id) : null;
    const eta = computeEta(o, loc, config);
    const showRider = o.rider_id && ['READY', 'PICKED_UP'].includes(o.status) && loc;
    return {
      id: o.id,
      status: o.status,
      total: o.total,
      currency: 'INR',
      payment_status: o.payment_status,
      customer_id: o.customer_id,
      restaurant_id: o.restaurant_id,
      rider_id: o.rider_id,
      items: JSON.parse(o.items_json),
      pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
      delivery: { lat: o.drop_lat, lng: o.drop_lng },
      eta_seconds: eta.eta_seconds,
      eta_basis: eta.eta_basis,
      rider_location: showRider ? { lat: loc.lat, lng: loc.lng, updated_at: iso(loc.ts), online: ctx.locations.isOnline(o.rider_id) } : null,
      cancel_reason: o.cancel_reason,
      created_at: iso(o.created_at),
      updated_at: iso(o.updated_at),
      timestamps: {
        paid_at: iso(o.paid_at), accepted_at: iso(o.accepted_at), ready_at: iso(o.ready_at), assigned_at: iso(o.assigned_at),
        picked_up_at: iso(o.picked_up_at), delivered_at: iso(o.delivered_at), cancelled_at: iso(o.cancelled_at),
      },
    };
  }

  function canView(user, o) {
    if (user.role === 'admin') return true;
    if (user.role === 'customer') return o.customer_id === user.id;
    if (user.role === 'restaurant') return o.restaurant_id === user.id;
    if (user.role === 'rider') return o.rider_id === user.id;
    return false;
  }

  function getForUser(user, id) {
    const o = getRow(id);
    if (!o) throw notFound('Order');
    if (!canView(user, o)) throw forbidden('This order does not belong to you');
    return o;
  }

  // ---- Create (idempotent) --------------------------------------------------------------------------
  function createOrder(user, idemKey, body) {
    const customer = stmt('SELECT * FROM users WHERE id = ?').get(user.id);
    if (!customer) throw new AppError(401, 'UNAUTHENTICATED', 'Unknown user');
    const input = parseOrderBody(body, customer);
    const hash = crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');

    return tx(() => {
      // Same (customer, key): same payload => return the original order; different payload => 422.
      const existing = stmt('SELECT * FROM orders WHERE customer_id = ? AND idem_key = ?').get(user.id, idemKey);
      if (existing) {
        if (existing.idem_hash !== hash) {
          throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
        }
        return { order: existing, replay: true };
      }
      const restaurant = stmt("SELECT * FROM users WHERE id = ? AND role = 'restaurant'").get(input.restaurantId);
      if (!restaurant) throw notFound('Restaurant');
      if (restaurant.lat == null) throw conflict('RESTAURANT_NO_LOCATION', 'Restaurant has no location configured');
      const id = crypto.randomUUID();
      const now = clock.now();
      stmt(`INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total, items_json,
              pickup_lat, pickup_lng, drop_lat, drop_lng, idem_key, idem_hash, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, user.id, restaurant.id, 'PLACED', 'PENDING', input.total, JSON.stringify(input.items),
          restaurant.lat, restaurant.lng, input.drop.lat, input.drop.lng, idemKey, hash, now, now);
      recordEvent(id, 'ORDER_PLACED', { total: input.total });
      return { order: getRow(id), replay: false };
    });
  }

  // ---- Status changes -------------------------------------------------------------------------------
  function changeStatus(user, orderId, target, reason) {
    if (!STATUSES.includes(target)) throw bad(`status must be one of ${STATUSES.join(', ')}`, [{ field: 'status', message: 'invalid value' }]);

    const result = tx(() => {
      const o = getRow(orderId);
      if (!o) throw notFound('Order');

      // 1. may this ROLE ever request this status?
      if (!(ROLE_TARGETS[user.role] || []).includes(target)) throw forbidden(`Role ${user.role} cannot set status ${target}`);
      // 2. is this user a participant in THIS order?
      if (user.role === 'customer' && o.customer_id !== user.id) throw forbidden('Not your order');
      if (user.role === 'restaurant' && o.restaurant_id !== user.id) throw forbidden('Not your order');
      if (user.role === 'rider' && o.rider_id !== user.id) throw forbidden('You are not the assigned rider for this order');
      // 3. is the transition legal from the current state?
      if (!TRANSITIONS[o.status].includes(target)) {
        throw conflict('ILLEGAL_TRANSITION', `Cannot move order from ${o.status} to ${target}`, { from: o.status, to: target, allowed: TRANSITIONS[o.status] });
      }
      // 4. business rules
      if (target === 'ACCEPTED' && o.payment_status !== 'PAID') {
        throw conflict('PAYMENT_REQUIRED', 'Order cannot be accepted before payment succeeds', { payment_status: o.payment_status });
      }
      if (target === 'CANCELLED' && user.role !== 'admin' && o.status === 'READY') {
        throw conflict('CANCELLATION_NOT_ALLOWED', 'Once the food is ready only an admin can cancel');
      }

      const now = clock.now();
      const col = TIMESTAMP_COL[target];
      const upd = stmt(`UPDATE orders SET status = ?, ${col} = ?, updated_at = ?, cancel_reason = COALESCE(?, cancel_reason)
                        WHERE id = ? AND status = ?`)
        .run(target, now, now, target === 'CANCELLED' ? (reason || `cancelled by ${user.role}`) : null, orderId, o.status);
      if (upd.changes !== 1) throw conflict('CONCURRENT_UPDATE', 'Order changed concurrently, retry');
      recordEvent(orderId, 'STATUS_CHANGED', { from: o.status, to: target, by: user.role, by_id: user.id });

      // Side effects that must be atomic with the status change (outbox):
      if (target === 'READY') ctx.queue.enqueue('dispatch', { order_id: orderId }, { dedupeKey: `dispatch:${orderId}` });
      if (target === 'DELIVERED') ctx.dispatch.wakeWaitingOrders(); // the rider has a free slot again
      if (target === 'CANCELLED') {
        stmt(`UPDATE offers SET status='CANCELLED', resolved_at=?, resolve_reason='order_cancelled' WHERE order_id=? AND status='PENDING'`).run(now, orderId);
      }
      return getRow(orderId);
    });

    ctx.tracking.publishOrder(orderId, 'status');
    return result;
  }

  function events(orderId) {
    return stmt('SELECT id, type, data_json, ts FROM order_events WHERE order_id = ? ORDER BY id').all(orderId)
      .map((e) => ({ type: e.type, data: e.data_json ? JSON.parse(e.data_json) : null, at: iso(e.ts), ts: e.ts }));
  }

  return { view, getRow, getForUser, canView, createOrder, changeStatus, recordEvent, events, TRANSITIONS, ACTIVE_STATUSES };
}

module.exports = { createOrderService, TRANSITIONS, STATUSES, ACTIVE_STATUSES, point };
