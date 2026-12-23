'use strict';
const crypto = require('crypto');
const { AppError, bad } = require('./errors');
const { signJwt, hashPassword, checkPassword } = require('./auth');
const { validLat, validLng } = require('./geo');

const BENGALURU = { lat: 12.9716, lng: 77.5946 };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function createUsers(ctx) {
  const { stmt, tx, clock, config } = ctx;

  const tokenFor = (u) => signJwt({ sub: u.id, role: u.role }, config.jwtSecret, config.jwtTtlSeconds, clock.now());
  const publicUser = (u) => ({ id: u.id, role: u.role, name: u.name, email: u.email, lat: u.lat, lng: u.lng, capacity: u.capacity });

  function insert({ role, name, email = null, password = null, lat = null, lng = null, capacity = null }) {
    const id = crypto.randomUUID();
    stmt('INSERT INTO users (id, role, name, email, pw_hash, lat, lng, capacity, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, role, name, email, password ? hashPassword(password) : null, lat, lng, capacity, clock.now());
    return stmt('SELECT * FROM users WHERE id = ?').get(id);
  }

  function register(body) {
    const b = body || {};
    const errs = [];
    if (!['customer', 'restaurant', 'rider'].includes(b.role)) errs.push({ field: 'role', message: 'must be customer, restaurant or rider' });
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 100) errs.push({ field: 'name', message: 'required string (max 100)' });
    if (typeof b.email !== 'string' || !EMAIL_RE.test(b.email)) errs.push({ field: 'email', message: 'valid email required' });
    if (typeof b.password !== 'string' || b.password.length < 6 || b.password.length > 200) errs.push({ field: 'password', message: 'min 6 characters' });
    const hasLoc = b.lat !== undefined || b.lng !== undefined;
    if (hasLoc && (!validLat(b.lat) || !validLng(b.lng))) errs.push({ field: 'lat/lng', message: 'invalid coordinates' });
    if (b.role === 'restaurant' && !hasLoc) errs.push({ field: 'lat/lng', message: 'restaurants need a location' });
    if (b.capacity !== undefined && (!Number.isInteger(b.capacity) || b.capacity < 1 || b.capacity > 10)) errs.push({ field: 'capacity', message: 'integer 1..10' });
    if (errs.length) throw bad('Invalid registration', errs);

    return tx(() => {
      if (stmt('SELECT 1 FROM users WHERE email = ?').get(b.email.toLowerCase())) throw new AppError(409, 'EMAIL_TAKEN', 'Email already registered');
      const u = insert({
        role: b.role, name: b.name.trim(), email: b.email.toLowerCase(), password: b.password,
        lat: hasLoc ? b.lat : null, lng: hasLoc ? b.lng : null,
        capacity: b.role === 'rider' ? (b.capacity ?? config.defaultCapacity) : null,
      });
      return { user: publicUser(u), token: tokenFor(u) };
    });
  }

  function login(body) {
    const b = body || {};
    if (typeof b.email !== 'string' || typeof b.password !== 'string') throw bad('email and password are required', [{ field: 'email', message: 'required' }, { field: 'password', message: 'required' }]);
    const u = stmt('SELECT * FROM users WHERE email = ?').get(b.email.toLowerCase());
    if (!u || !checkPassword(b.password, u.pw_hash)) throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
    return { user: publicUser(u), token: tokenFor(u) };
  }

  // Test hook: POST /api/eval/actors (only when ENABLE_EVAL=true). Actors get tokens but no password.
  function createEvalActors(body) {
    const b = body || {};
    const count = (k) => {
      const n = b[k] === undefined ? 0 : b[k];
      if (!Number.isInteger(n) || n < 0 || n > 5000) throw bad(`${k} must be an integer 0..5000`, [{ field: k, message: 'integer 0..5000' }]);
      return n;
    };
    const nRiders = count('riders'), nRest = count('restaurants'), nCust = count('customers');
    const near = b.near && validLat(b.near.lat) && validLng(b.near.lng) ? b.near : BENGALURU;
    if (b.near && near === BENGALURU) throw bad('near must be {lat,lng}', [{ field: 'near', message: 'invalid coordinates' }]);
    const capacity = b.rider_capacity === undefined ? config.defaultCapacity : b.rider_capacity;
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 10) throw bad('rider_capacity must be an integer 1..10', [{ field: 'rider_capacity', message: 'integer 1..10' }]);

    const jitter = () => (Math.random() - 0.5) * 0.02; // about +-1.1 km
    const spot = () => ({ lat: Math.max(-89, Math.min(89, near.lat + jitter())), lng: near.lng + jitter() });
    const out = { riders: [], restaurants: [], customers: [] };
    tx(() => {
      for (let i = 0; i < nRiders; i++) {
        const p = spot();
        const u = insert({ role: 'rider', name: `eval-rider-${i + 1}`, lat: p.lat, lng: p.lng, capacity });
        ctx.locations.ping(u.id, p.lat, p.lng); // starts online near `near`; the test then pings real positions
        out.riders.push({ id: u.id, token: tokenFor(u), capacity });
      }
      for (let i = 0; i < nRest; i++) {
        const p = spot();
        const u = insert({ role: 'restaurant', name: `eval-restaurant-${i + 1}`, lat: p.lat, lng: p.lng });
        out.restaurants.push({ id: u.id, token: tokenFor(u) });
      }
      for (let i = 0; i < nCust; i++) {
        const p = spot();
        const u = insert({ role: 'customer', name: `eval-customer-${i + 1}`, lat: p.lat, lng: p.lng });
        out.customers.push({ id: u.id, token: tokenFor(u) });
      }
    });
    return out;
  }

  function seed() {
    const has = (email) => stmt('SELECT 1 FROM users WHERE email = ?').get(email);
    if (!has(config.adminEmail)) insert({ role: 'admin', name: 'Admin', email: config.adminEmail, password: config.adminPassword });
    if (!config.seedDemo) return;
    if (!has('customer@tomato.test')) insert({ role: 'customer', name: 'Demo Customer', email: 'customer@tomato.test', password: 'customer123', lat: 12.975, lng: 77.6 });
    if (!has('restaurant@tomato.test')) insert({ role: 'restaurant', name: 'Demo Restaurant', email: 'restaurant@tomato.test', password: 'restaurant123', lat: BENGALURU.lat, lng: BENGALURU.lng });
    if (!has('rider@tomato.test')) insert({ role: 'rider', name: 'Demo Rider', email: 'rider@tomato.test', password: 'rider123', lat: 12.9725, lng: 77.5955, capacity: 2 });
  }

  const listRestaurants = () => stmt("SELECT id, name, lat, lng FROM users WHERE role = 'restaurant' ORDER BY name LIMIT 200").all();

  return { register, login, createEvalActors, seed, listRestaurants, tokenFor };
}

module.exports = { createUsers };
