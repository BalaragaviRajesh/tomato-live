'use strict';
const { haversine } = require('./geo');

// Rider location store.
//  * Hot path (ping): O(1) update of an in-memory map + a grid index. No SQL on the request path.
//  * Durability: dirty entries are written to SQLite in ONE transaction every second (write coalescing:
//    a rider pinging every 5 s produces at most 1 row-write per flush, however many pings arrive).
//  * Nearest-rider query: scan only the grid cells that intersect the search radius.
//  * Offline: a rider whose last ping is older than offlineAfterMs is ignored by queries (correctness does
//    not depend on a timer) and the sweeper removes it from the index and tells dispatch about it.
// Multi-instance deployment: replace this module with Redis GEO (GEOADD / GEOSEARCH) - same interface.
const CELL = 0.01; // degrees, about 1.1 km

function createLocationStore(ctx) {
  const { db, tx, stmt, config, clock } = ctx;
  const riders = new Map(); // id -> { lat, lng, ts, speed, online, cell, prevLat, prevLng, prevTs }
  const cells = new Map(); // "cx:cy" -> Set<id>
  const dirty = new Set();

  const cellOf = (lat, lng) => `${Math.floor(lat / CELL)}:${Math.floor(lng / CELL)}`;
  const addToCell = (id, c) => { let s = cells.get(c); if (!s) cells.set(c, (s = new Set())); s.add(id); };
  const removeFromCell = (id, c) => {
    const s = cells.get(c);
    if (s) { s.delete(id); if (s.size === 0) cells.delete(c); }
  };

  function ping(id, lat, lng) {
    const now = clock.now();
    let e = riders.get(id);
    const c = cellOf(lat, lng);
    if (!e) {
      e = { lat, lng, ts: now, speed: null, online: true, cell: c };
      riders.set(id, e);
      addToCell(id, c);
    } else {
      // speed estimate (EMA) from consecutive pings, used by the ETA
      const dt = (now - e.ts) / 1000;
      if (dt >= 1 && dt <= 30) {
        const v = Math.min(40, haversine(e.lat, e.lng, lat, lng) / dt);
        e.speed = e.speed == null ? v : 0.7 * e.speed + 0.3 * v;
      }
      if (!e.online || e.cell !== c) {
        if (e.online) removeFromCell(id, e.cell);
        addToCell(id, c);
        e.cell = c;
        e.online = true;
      }
      e.lat = lat; e.lng = lng; e.ts = now;
    }
    dirty.add(id);
    return e;
  }

  const get = (id) => riders.get(id) || null;
  const isOnline = (id) => {
    const e = riders.get(id);
    return !!e && clock.now() - e.ts <= config.offlineAfterMs;
  };

  // Online riders within radiusM of (lat,lng), nearest first. `accept(id)` lets the caller filter cheaply.
  function nearest(lat, lng, radiusM, accept = () => true) {
    const now = clock.now();
    const dLat = radiusM / 111_320 / CELL;
    const dLng = radiusM / (111_320 * Math.max(0.01, Math.cos((lat * Math.PI) / 180))) / CELL;
    const cy0 = Math.floor(lat / CELL), cx0 = Math.floor(lng / CELL);
    const out = [];
    for (let cy = cy0 - Math.ceil(dLat); cy <= cy0 + Math.ceil(dLat); cy++) {
      for (let cx = cx0 - Math.ceil(dLng); cx <= cx0 + Math.ceil(dLng); cx++) {
        const set = cells.get(`${cy}:${cx}`);
        if (!set) continue;
        for (const id of set) {
          const e = riders.get(id);
          if (now - e.ts > config.offlineAfterMs) continue; // silent too long => offline
          const d = haversine(lat, lng, e.lat, e.lng);
          if (d <= radiusM && accept(id)) out.push({ id, dist: d, lat: e.lat, lng: e.lng });
        }
      }
    }
    return out.sort((a, b) => a.dist - b.dist);
  }

  // Marks stale riders offline and returns their ids.
  function sweepOffline() {
    const now = clock.now();
    const gone = [];
    for (const [id, e] of riders) {
      if (e.online && now - e.ts > config.offlineAfterMs) {
        e.online = false;
        removeFromCell(id, e.cell);
        gone.push(id);
      }
    }
    return gone;
  }

  function flush() {
    if (dirty.size === 0) return 0;
    const ids = [...dirty];
    dirty.clear();
    const up = stmt(`INSERT INTO rider_locations (rider_id, lat, lng, ts) VALUES (?,?,?,?)
                     ON CONFLICT(rider_id) DO UPDATE SET lat=excluded.lat, lng=excluded.lng, ts=excluded.ts`);
    tx(() => { for (const id of ids) { const e = riders.get(id); if (e) up.run(id, e.lat, e.lng, e.ts); } });
    return ids.length;
  }

  function load() {
    const now = clock.now();
    for (const r of db.prepare('SELECT rider_id, lat, lng, ts FROM rider_locations').all()) {
      const online = now - r.ts <= config.offlineAfterMs;
      const cell = cellOf(r.lat, r.lng);
      riders.set(r.rider_id, { lat: r.lat, lng: r.lng, ts: r.ts, speed: null, online, cell });
      if (online) addToCell(r.rider_id, cell);
    }
  }

  const stats = () => ({ tracked: riders.size, online: [...riders.values()].filter((e) => e.online).length, dirty: dirty.size });

  return { ping, get, isOnline, nearest, sweepOffline, flush, load, stats };
}

module.exports = { createLocationStore };
