'use strict';
const crypto = require('crypto');
const { AppError, forbidden } = require('./errors');

const b64u = (buf) => Buffer.from(buf).toString('base64url');

// Minimal HS256 JWT (no dependency, easy to read).
function signJwt(payload, secret, ttlS, nowMs = Date.now()) {
  const iat = Math.floor(nowMs / 1000);
  const body = { ...payload, iat, exp: iat + ttlS };
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const data = `${head}.${b64u(JSON.stringify(body))}`;
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyJwt(token, secret, nowMs = Date.now()) {
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const expected = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest();
  let given;
  try { given = Buffer.from(s, 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    if (header.alg !== 'HS256') return null; // reject "none" and friends
    const body = JSON.parse(Buffer.from(p, 'base64url').toString());
    if (typeof body.exp !== 'number' || body.exp * 1000 < nowMs) return null;
    return body;
  } catch { return null; }
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 32);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function checkPassword(pw, stored) {
  if (!stored) return false;
  const [saltHex, hashHex] = stored.split(':');
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 32);
  const want = Buffer.from(hashHex, 'hex');
  return hash.length === want.length && crypto.timingSafeEqual(hash, want);
}

function tokenFromRequest(req, allowQuery) {
  const h = req.headers.authorization;
  if (h && /^bearer /i.test(h)) return h.slice(7).trim();
  if (allowQuery && req.query && typeof req.query.token === 'string') return req.query.token; // EventSource cannot set headers
  return null;
}

// Returns a Fastify preHandler that requires a valid JWT and (optionally) one of the roles.
function authenticate(ctx) {
  return (roles = [], { allowQueryToken = false } = {}) => async (req) => {
    const token = tokenFromRequest(req, allowQueryToken);
    if (!token) throw new AppError(401, 'UNAUTHENTICATED', 'Missing bearer token');
    const claims = verifyJwt(token, ctx.config.jwtSecret, ctx.clock.now());
    if (!claims) throw new AppError(401, 'UNAUTHENTICATED', 'Invalid or expired token');
    req.user = { id: claims.sub, role: claims.role };
    if (roles.length && !roles.includes(claims.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
  };
}

module.exports = { signJwt, verifyJwt, hashPassword, checkPassword, authenticate };
