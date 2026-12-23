'use strict';
const { haversine } = require('./geo');

// Rule-based delay classifier for ops. Every reason is derived from timestamps / events / offers that are
// stored for the order, and carries its evidence, so nothing here is guessed.
const fmt = (s) => (s >= 120 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`);

function createDelayClassifier(ctx) {
  const { stmt, clock, config } = ctx;

  function classify(o) {
    const now = clock.now();
    const reasons = [];
    const add = (code, secondsOver, explanation, evidence) =>
      reasons.push({ code, seconds_over: Math.round(secondsOver), explanation, evidence });
    const sec = (ms) => ms / 1000;

    if (o.status === 'CANCELLED') return { order_id: o.id, status: o.status, is_late: false, reasons: [], primary_reason: null };

    // 1. Payment not confirmed
    if (o.status === 'PLACED' && o.payment_status !== 'PAID') {
      const waited = sec(now - o.created_at);
      if (waited > config.slaPaymentS) add('PAYMENT_PENDING', waited - config.slaPaymentS, `Payment has not been confirmed for ${fmt(waited)}, so the restaurant cannot start.`, { waited_s: Math.round(waited) });
    }
    // 2. Restaurant slow to prepare
    if (o.accepted_at) {
      const end = o.ready_at || (o.status === 'ACCEPTED' ? now : null);
      if (end) {
        const prep = sec(end - o.accepted_at);
        if (prep > config.slaPrepS) add('RESTAURANT_SLOW', prep - config.slaPrepS, `The restaurant took ${fmt(prep)} to prepare the food (target ${fmt(config.slaPrepS)}).`, { prep_s: Math.round(prep) });
      }
    }
    // 3. Waiting for a rider
    if (o.ready_at) {
      const end = o.assigned_at || (o.status === 'READY' ? now : null);
      if (end) {
        const wait = sec(end - o.ready_at);
        if (wait > config.slaAssignS) {
          const expired = stmt(`SELECT COUNT(*) AS n FROM offers WHERE order_id = ? AND status = 'EXPIRED'`).get(o.id).n;
          const noRider = stmt(`SELECT 1 FROM order_events WHERE order_id = ? AND type = 'NO_RIDER_AVAILABLE' LIMIT 1`).get(o.id);
          if (noRider) add('NO_RIDER_AVAILABLE', wait - config.slaAssignS, `No free rider was nearby; it took ${fmt(wait)} to get one.`, { wait_s: Math.round(wait), expired_offers: expired });
          if (expired > 0) add('RIDER_DID_NOT_ACCEPT', wait - config.slaAssignS, `${expired} rider offer(s) expired without being accepted.`, { expired_offers: expired, wait_s: Math.round(wait) });
          if (!noRider && expired === 0) add('ASSIGNMENT_SLOW', wait - config.slaAssignS, `Assigning a rider took ${fmt(wait)}.`, { wait_s: Math.round(wait) });
        }
      }
    }
    // 4. Rider slow to reach the restaurant
    if (o.assigned_at) {
      const end = o.picked_up_at || (o.status === 'READY' ? now : null);
      if (end) {
        const t = sec(end - o.assigned_at);
        if (t > config.slaPickupS) add('RIDER_SLOW_TO_PICKUP', t - config.slaPickupS, `The rider needed ${fmt(t)} to reach the restaurant.`, { pickup_s: Math.round(t) });
      }
    }
    // 5. Assigned rider went silent
    if (o.rider_id && ['READY', 'PICKED_UP'].includes(o.status) && !ctx.locations.isOnline(o.rider_id)) {
      const loc = ctx.locations.get(o.rider_id);
      add('RIDER_OFFLINE', loc ? sec(now - loc.ts) : 0, 'The assigned rider has stopped sending location updates.', { last_seen_s_ago: loc ? Math.round(sec(now - loc.ts)) : null });
    }
    // 6. Slow transit
    if (o.picked_up_at) {
      const transit = sec((o.delivered_at || now) - o.picked_up_at);
      const expected = (haversine(o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng) * config.roadFactor) / config.defaultSpeedMps + 300;
      if (transit > expected + 300) add('DELIVERY_SLOW', transit - expected, `The trip to you took ${fmt(transit)} against an expected ${fmt(expected)}.`, { transit_s: Math.round(transit), expected_s: Math.round(expected) });
    }
    // 7. Catch-all
    const age = sec((o.delivered_at || now) - o.created_at);
    if (age > config.slaTotalS && reasons.length === 0) add('OVERALL_SLA_EXCEEDED', age - config.slaTotalS, `The order has taken ${fmt(age)} in total (target ${fmt(config.slaTotalS)}).`, { total_s: Math.round(age) });

    reasons.sort((a, b) => b.seconds_over - a.seconds_over);
    return { order_id: o.id, status: o.status, is_late: reasons.length > 0, reasons, primary_reason: reasons[0] ? reasons[0].code : null };
  }

  // Ops view: classify every active order and count by primary reason.
  function summary(limit = 500) {
    const rows = stmt(`SELECT * FROM orders WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP') ORDER BY created_at LIMIT ?`).all(limit);
    const late = rows.map(classify).filter((c) => c.is_late);
    const by_reason = {};
    for (const c of late) by_reason[c.primary_reason] = (by_reason[c.primary_reason] || 0) + 1;
    return { active_orders: rows.length, late_orders: late.length, by_primary_reason: by_reason, orders: late };
  }

  return { classify, summary };
}

module.exports = { createDelayClassifier };
