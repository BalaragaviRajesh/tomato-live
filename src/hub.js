'use strict';
// In-process pub/sub used by the SSE gateway. For several instances swap this for Redis pub/sub;
// the interface (subscribe/publish) stays the same.
function createHub() {
  const subs = new Map(); // orderId -> Set<fn>
  let count = 0;
  return {
    subscribe(orderId, fn) {
      if (!subs.has(orderId)) subs.set(orderId, new Set());
      subs.get(orderId).add(fn);
      count++;
      return () => {
        const set = subs.get(orderId);
        if (set && set.delete(fn)) {
          count--;
          if (set.size === 0) subs.delete(orderId);
        }
      };
    },
    publish(orderId, event, data) {
      const set = subs.get(orderId);
      if (!set) return;
      for (const fn of set) {
        try { fn(event, data); } catch (_) { /* a broken client must not break others */ }
      }
    },
    hasSubscribers: (orderId) => (orderId ? subs.has(orderId) : count > 0),
    size: () => count,
  };
}

module.exports = { createHub };
