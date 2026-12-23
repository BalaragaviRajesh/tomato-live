'use strict';
const { haversine } = require('./geo');

const PICKUP_HANDLING_S = 120; // time at the restaurant counter
const PREP_ALLOWANCE_S = 600; // used only for a rough estimate before a rider is assigned

// ETA in seconds until delivery.
//  * PICKED_UP        : rider -> customer
//  * READY + rider    : rider -> restaurant + handling + restaurant -> customer
//  * otherwise        : rough estimate (restaurant -> customer travel + allowance), labelled "estimate"
// Speed is the rider's measured speed (EMA of recent pings) clamped to a sane range, else a default.
function computeEta(order, riderLoc, config) {
  if (['DELIVERED', 'CANCELLED'].includes(order.status)) return { eta_seconds: 0, eta_basis: 'final' };
  const speed = Math.min(15, Math.max(3, (riderLoc && riderLoc.speed) || config.defaultSpeedMps));
  const leg = (aLat, aLng, bLat, bLng) => (haversine(aLat, aLng, bLat, bLng) * config.roadFactor) / speed;

  if (order.rider_id && riderLoc) {
    if (order.status === 'PICKED_UP') {
      return { eta_seconds: Math.round(leg(riderLoc.lat, riderLoc.lng, order.drop_lat, order.drop_lng)), eta_basis: 'rider_position' };
    }
    if (order.status === 'READY') {
      const s = leg(riderLoc.lat, riderLoc.lng, order.pickup_lat, order.pickup_lng) + PICKUP_HANDLING_S +
        leg(order.pickup_lat, order.pickup_lng, order.drop_lat, order.drop_lng);
      return { eta_seconds: Math.round(s), eta_basis: 'rider_position' };
    }
  }
  const s = leg(order.pickup_lat, order.pickup_lng, order.drop_lat, order.drop_lng) + PREP_ALLOWANCE_S;
  return { eta_seconds: Math.round(s), eta_basis: 'estimate' };
}

module.exports = { computeEta };
