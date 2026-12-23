'use strict';
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

// All timestamps are integer milliseconds since epoch.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name TEXT NOT NULL,
  email TEXT UNIQUE,
  pw_hash TEXT,
  lat REAL, lng REAL,
  capacity INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES users(id),
  restaurant_id TEXT NOT NULL REFERENCES users(id),
  rider_id TEXT REFERENCES users(id),
  status TEXT NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'PENDING',
  total REAL NOT NULL,
  items_json TEXT NOT NULL,
  pickup_lat REAL NOT NULL, pickup_lng REAL NOT NULL,
  drop_lat REAL NOT NULL, drop_lng REAL NOT NULL,
  idem_key TEXT NOT NULL,
  idem_hash TEXT NOT NULL,
  cancel_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  paid_at INTEGER, accepted_at INTEGER, ready_at INTEGER, assigned_at INTEGER,
  picked_up_at INTEGER, delivered_at INTEGER, cancelled_at INTEGER,
  UNIQUE (customer_id, idem_key)
);
CREATE INDEX IF NOT EXISTS orders_rider_status ON orders (rider_id, status);
CREATE INDEX IF NOT EXISTS orders_restaurant ON orders (restaurant_id, status);
CREATE INDEX IF NOT EXISTS orders_customer ON orders (customer_id, created_at);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  type TEXT NOT NULL,
  data_json TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events (order_id, id);

CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  rider_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL,               -- PENDING | ACCEPTED | EXPIRED | CANCELLED
  distance_m REAL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolve_reason TEXT
);
CREATE INDEX IF NOT EXISTS offers_rider_status ON offers (rider_id, status);
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id, status);
CREATE INDEX IF NOT EXISTS offers_pending_expiry ON offers (status, expires_at);
-- Database-level safety net: at most one live offer and at most one accepted offer per order.
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS one_accepted_offer_per_order ON offers (order_id) WHERE status = 'ACCEPTED';

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  dedupe_key TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',  -- PENDING | RUNNING | DONE | FAILED
  run_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs (status, run_at);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_dedupe ON jobs (dedupe_key) WHERE status IN ('PENDING','RUNNING');

CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,                -- provider event id => replay protection
  order_id TEXT,
  type TEXT,
  amount REAL,
  outcome TEXT,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rider_locations (
  rider_id TEXT PRIMARY KEY,
  lat REAL NOT NULL, lng REAL NOT NULL,
  ts INTEGER NOT NULL
);
`;

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

// BEGIN IMMEDIATE takes the write lock up front, so two writers can never interleave a
// read-check-write sequence, even across processes sharing the same file.
function makeTx(db) {
  let depth = 0;
  return function tx(fn) {
    if (depth > 0) return fn(); // already inside a transaction
    db.exec('BEGIN IMMEDIATE');
    depth++;
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    } finally {
      depth--;
    }
  };
}

function makeStmt(db) {
  const cache = new Map();
  return (sql) => {
    let s = cache.get(sql);
    if (!s) { s = db.prepare(sql); cache.set(sql, s); }
    return s;
  };
}

module.exports = { openDb, makeTx, makeStmt };
