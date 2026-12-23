'use strict';
const { computeEta } = require('./eta');

const iso = (ms) => new Date(ms).toISOString();

// Realtime gateway (Server-Sent Events). Every JSON payload carries a "type" field, so a client can use
// either the SSE event name or the payload.
//   snapshot  - sent on connect: full order view (status, rider_location, eta_seconds)
//   status    - order status / payment / assignment changed
//   location  - the assigned rider moved; includes an updated ETA
function createTracking(ctx) {
  const { stmt, hub, config } = ctx;
  const FINAL = ['DELIVERED', 'CANCELLED'];

  function publishOrder(orderId, event) {
    if (!hub.hasSubscribers(orderId)) return;
    const o = ctx.orders.getRow(orderId);
    if (o) hub.publish(orderId, event, { type: event, ...ctx.orders.view(o) });
  }

  // Called after every rider ping. Cheap when nobody is watching.
  function onRiderPing(riderId) {
    if (!hub.hasSubscribers()) return;
    const loc = ctx.locations.get(riderId);
    const rows = stmt("SELECT * FROM orders WHERE rider_id = ? AND status IN ('READY','PICKED_UP')").all(riderId);
    for (const o of rows) {
      if (!hub.hasSubscribers(o.id)) continue;
      const eta = computeEta(o, loc, config);
      hub.publish(o.id, 'location', {
        type: 'location', order_id: o.id, status: o.status,
        rider_location: { lat: loc.lat, lng: loc.lng, updated_at: iso(loc.ts) },
        eta_seconds: eta.eta_seconds, eta_basis: eta.eta_basis,
      });
    }
  }

  function stream(req, reply, order) {
    reply.hijack(); // we own the socket from here on
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.write('retry: 3000\n\n');

    const snapshot = { type: 'snapshot', ...ctx.orders.view(order) };
    send('snapshot', snapshot);
    if (FINAL.includes(order.status)) { res.end(); return; }

    let unsub = null;
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
    const cleanup = () => { clearInterval(heartbeat); if (unsub) unsub(); unsub = null; };
    unsub = hub.subscribe(order.id, (event, data) => {
      send(event, data);
      if (data.status && FINAL.includes(data.status)) { cleanup(); res.end(); }
    });
    req.raw.on('close', cleanup);
  }

  return { publishOrder, onRiderPing, stream };
}

module.exports = { createTracking };
