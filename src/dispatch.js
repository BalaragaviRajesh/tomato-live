'use strict';
const crypto = require('crypto');
const { AppError, notFound, forbidden } = require('./errors');

// Dispatch = "find the nearest free rider and OFFER the order; the rider has offerTtlMs to accept".
//
// Why double assignment is impossible (three independent layers):
//  1. Every state change is a SQLite BEGIN IMMEDIATE transaction => check-then-write is atomic.
//  2. The accept does a conditional write:  UPDATE orders SET rider_id=? WHERE id=? AND rider_id IS NULL
//     and only succeeds if exactly 1 row changed.
//  3. Partial unique indexes: at most ONE pending and ONE accepted offer per order (see db.js).
// Capacity is enforced inside the same transaction that assigns (count active orders < capacity), and pending
// offers also reserve a slot so we never offer more than a rider could accept.
function createDispatch(ctx) {
  const { stmt, tx, clock, config } = ctx;

  const activeLoad = (riderId) => stmt(`SELECT COUNT(*) AS n FROM orders WHERE rider_id = ? AND status IN ('READY','PICKED_UP')`).get(riderId).n;
  const pendingOffers = (riderId) => stmt(`SELECT COUNT(*) AS n FROM offers WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?`).get(riderId, clock.now()).n;
  const capacityOf = (riderId) => {
    const r = stmt(`SELECT capacity FROM users WHERE id = ? AND role = 'rider'`).get(riderId);
    return r ? (r.capacity ?? config.defaultCapacity) : 0;
  };

  // ---- Job handler: runs in the worker, never in an HTTP request --------------------------------------
  function dispatchJob({ order_id: orderId }, job) {
    const outcome = tx(() => {
      const o = ctx.orders.getRow(orderId);
      if (!o || o.status !== 'READY' || o.rider_id) return { done: true };
      const now = clock.now();

      const live = stmt(`SELECT * FROM offers WHERE order_id = ? AND status = 'PENDING'`).get(orderId);
      if (live) {
        if (live.expires_at > now) return { retryInMs: live.expires_at - now + 20 }; // wait for the rider
        resolveOffer(live.id, 'EXPIRED', 'timeout');
      }

      // Riders that already got an offer for this order recently are skipped (they let it expire).
      const excluded = new Set(stmt('SELECT rider_id FROM offers WHERE order_id = ? AND created_at > ?')
        .all(orderId, now - config.offerExcludeMs).map((r) => r.rider_id));
      const candidates = ctx.locations.nearest(o.pickup_lat, o.pickup_lng, config.dispatchRadiusM, (id) => !excluded.has(id));
      for (const c of candidates) {
        const cap = capacityOf(c.id);
        if (cap > 0 && activeLoad(c.id) + pendingOffers(c.id) < cap) {
          const offerId = crypto.randomUUID();
          stmt(`INSERT INTO offers (id, order_id, rider_id, status, distance_m, created_at, expires_at)
                VALUES (?,?,?,?,?,?,?)`).run(offerId, orderId, c.id, 'PENDING', Math.round(c.dist), now, now + config.offerTtlMs);
          ctx.orders.recordEvent(orderId, 'OFFER_SENT', { offer_id: offerId, rider_id: c.id, distance_m: Math.round(c.dist) });
          return { retryInMs: config.offerTtlMs + 20 };
        }
      }
      // Nobody free right now: keep trying until we give up.
      if (now - o.ready_at > config.dispatchGiveUpMs) {
        ctx.orders.recordEvent(orderId, 'DISPATCH_GAVE_UP', {});
        return { done: true };
      }
      if (!stmt(`SELECT 1 FROM order_events WHERE order_id=? AND type='NO_RIDER_AVAILABLE' LIMIT 1`).get(orderId)) {
        ctx.orders.recordEvent(orderId, 'NO_RIDER_AVAILABLE', { radius_m: config.dispatchRadiusM });
      }
      return { retryInMs: config.dispatchRetryMs };
    });
    return outcome.done ? undefined : { retryInMs: outcome.retryInMs };
  }

  function resolveOffer(offerId, status, reason) {
    stmt(`UPDATE offers SET status = ?, resolved_at = ?, resolve_reason = ? WHERE id = ? AND status = 'PENDING'`)
      .run(status, clock.now(), reason, offerId);
  }

  // ---- Rider accepts an offer ---------------------------------------------------------------------
  function acceptOffer(user, riderId, offerId) {
    if (user.role !== 'admin' && user.id !== riderId) throw forbidden('Riders can only accept their own offers');

    const out = tx(() => {
      const offer = stmt('SELECT * FROM offers WHERE id = ?').get(offerId);
      if (!offer || offer.rider_id !== riderId) return { error: notFound('Offer') };
      const now = clock.now();

      if (offer.status === 'ACCEPTED') return { ok: true, offer, already: true }; // idempotent retry
      if (offer.status === 'PENDING' && offer.expires_at <= now) {
        // Too late. Mark expired and make sure the order moves on to the next rider.
        resolveOffer(offer.id, 'EXPIRED', 'timeout');
        ctx.queue.enqueue('dispatch', { order_id: offer.order_id }, { dedupeKey: `dispatch:${offer.order_id}` });
        return { commit: true, error: new AppError(410, 'OFFER_EXPIRED', 'This offer expired; the order was offered to another rider') };
      }
      if (offer.status !== 'PENDING') {
        const code = offer.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_NOT_AVAILABLE';
        return { error: new AppError(offer.status === 'EXPIRED' ? 410 : 409, code, `Offer is ${offer.status.toLowerCase()}`) };
      }

      const order = ctx.orders.getRow(offer.order_id);
      if (!order || order.status !== 'READY' || order.rider_id) {
        resolveOffer(offer.id, 'CANCELLED', 'order_unavailable');
        return { commit: true, error: new AppError(409, 'ORDER_NOT_AVAILABLE', 'Order is no longer available') };
      }
      // Capacity check, inside the same write transaction as the assignment.
      const cap = capacityOf(riderId);
      if (activeLoad(riderId) >= cap) {
        resolveOffer(offer.id, 'CANCELLED', 'rider_at_capacity');
        ctx.queue.enqueue('dispatch', { order_id: order.id }, { dedupeKey: `dispatch:${order.id}` });
        return { commit: true, error: new AppError(409, 'RIDER_AT_CAPACITY', `Rider already carries ${cap} order(s)`) };
      }
      // Conditional write: succeeds for exactly one rider.
      const upd = stmt(`UPDATE orders SET rider_id = ?, assigned_at = ?, updated_at = ? WHERE id = ? AND rider_id IS NULL AND status = 'READY'`)
        .run(riderId, now, now, order.id);
      if (upd.changes !== 1) {
        resolveOffer(offer.id, 'CANCELLED', 'lost_race');
        return { commit: true, error: new AppError(409, 'ORDER_NOT_AVAILABLE', 'Another rider got this order') };
      }
      stmt(`UPDATE offers SET status = 'ACCEPTED', resolved_at = ?, resolve_reason = 'accepted' WHERE id = ?`).run(now, offer.id);
      ctx.orders.recordEvent(order.id, 'RIDER_ASSIGNED', { rider_id: riderId, offer_id: offer.id });
      return { ok: true, offer: { ...offer, status: 'ACCEPTED' }, orderId: order.id };
    });

    // `tx` rolls back when the callback throws, but for the "commit then fail" cases we returned an error object.
    if (out.error) throw out.error;
    if (out.orderId) ctx.tracking.publishOrder(out.orderId, 'status');
    return out;
  }

  // Offers a rider can currently act on.
  function listOffers(riderId) {
    const now = clock.now();
    return stmt(`SELECT f.id AS offer_id, f.order_id, f.distance_m, f.expires_at, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng, o.total
                 FROM offers f JOIN orders o ON o.id = f.order_id
                 WHERE f.rider_id = ? AND f.status = 'PENDING' AND f.expires_at > ? ORDER BY f.created_at`).all(riderId, now)
      .map((r) => ({
        offer_id: r.offer_id, order_id: r.order_id, distance_m: r.distance_m,
        expires_at: new Date(r.expires_at).toISOString(), expires_in_ms: r.expires_at - now,
        pickup: { lat: r.pickup_lat, lng: r.pickup_lng }, delivery: { lat: r.drop_lat, lng: r.drop_lng }, total: r.total,
      }));
  }

  // ---- Periodic sweeps -----------------------------------------------------------------------------
  // Offers whose 30 s elapsed: expire them and re-run dispatch for their orders.
  function expireOffers() {
    const now = clock.now();
    const due = stmt(`SELECT id, order_id FROM offers WHERE status = 'PENDING' AND expires_at <= ?`).all(now);
    if (!due.length) return 0;
    tx(() => {
      for (const d of due) {
        resolveOffer(d.id, 'EXPIRED', 'timeout');
        ctx.orders.recordEvent(d.order_id, 'OFFER_EXPIRED', { offer_id: d.id });
        ctx.queue.enqueue('dispatch', { order_id: d.order_id }, { dedupeKey: `dispatch:${d.order_id}` });
      }
    });
    return due.length;
  }

  // Riders that went silent: their pending offers are withdrawn immediately instead of waiting for the TTL.
  function sweepOfflineRiders() {
    const gone = ctx.locations.sweepOffline();
    if (!gone.length) return gone;
    tx(() => {
      for (const riderId of gone) {
        const pend = stmt(`SELECT id, order_id FROM offers WHERE rider_id = ? AND status = 'PENDING'`).all(riderId);
        for (const p of pend) {
          resolveOffer(p.id, 'EXPIRED', 'rider_offline');
          ctx.orders.recordEvent(p.order_id, 'OFFER_EXPIRED', { offer_id: p.id, reason: 'rider_offline' });
          ctx.queue.enqueue('dispatch', { order_id: p.order_id }, { dedupeKey: `dispatch:${p.order_id}` });
        }
        const active = stmt(`SELECT id FROM orders WHERE rider_id = ? AND status IN ('READY','PICKED_UP')`).all(riderId);
        for (const a of active) ctx.orders.recordEvent(a.id, 'RIDER_OFFLINE', { rider_id: riderId });
      }
    });
    return gone;
  }

  // A rider just freed a slot: re-run dispatch NOW for READY orders that are waiting without any live offer,
  // instead of waiting for their next retry tick.
  function wakeWaitingOrders() {
    stmt(`UPDATE jobs SET run_at = ? WHERE type = 'dispatch' AND status = 'PENDING' AND run_at > ?
          AND json_extract(payload_json, '$.order_id') IN (
            SELECT o.id FROM orders o WHERE o.status = 'READY' AND o.rider_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING'))`)
      .run(clock.now(), clock.now());
    ctx.queue.kick();
  }

  // Admin: force a new dispatch round (e.g. after DISPATCH_GAVE_UP).
  function redispatch(orderId) {
    ctx.queue.enqueue('dispatch', { order_id: orderId }, { dedupeKey: `dispatch:${orderId}` });
  }

  ctx.queue.register('dispatch', dispatchJob);
  return { dispatchJob, acceptOffer, listOffers, expireOffers, sweepOfflineRiders, redispatch, wakeWaitingOrders };
}

module.exports = { createDispatch };
