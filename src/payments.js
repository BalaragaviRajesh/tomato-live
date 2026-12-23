'use strict';
const crypto = require('crypto');
const { AppError, bad, notFound } = require('./errors');

// Stripe-style signature header:  X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
// We verify against the RAW bytes (never re-serialised JSON) with a constant-time compare, then check the
// timestamp is within a tolerance window so an old captured request cannot be replayed later.
function sign(secret, t, rawBody) {
  return crypto.createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${t}.`), Buffer.from(rawBody)])).digest('hex');
}

function verifySignature(rawBody, header, secret, toleranceS, nowMs) {
  const fail = (msg) => new AppError(401, 'INVALID_SIGNATURE', msg);
  if (!header || typeof header !== 'string') throw fail('Missing X-Signature header');
  let t = null;
  const sigs = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't') t = v;
    if (k === 'v1') sigs.push(v);
  }
  if (!t || !/^\d{1,12}$/.test(t) || sigs.length === 0) throw fail('Malformed X-Signature header');
  const expected = Buffer.from(sign(secret, t, rawBody), 'hex');
  const ok = sigs.some((s) => {
    if (!/^[0-9a-fA-F]{64}$/.test(s)) return false;
    return crypto.timingSafeEqual(Buffer.from(s, 'hex'), expected);
  });
  if (!ok) throw fail('Signature mismatch');
  if (Math.abs(nowMs / 1000 - Number(t)) > toleranceS) throw fail('Signature timestamp outside tolerance (possible replay)');
}

function createPayments(ctx) {
  const { stmt, tx, clock, config } = ctx;

  function handleWebhook(rawBody, signatureHeader) {
    verifySignature(rawBody, signatureHeader, config.webhookSecret, config.webhookToleranceS, clock.now());

    let evt;
    try { evt = JSON.parse(Buffer.from(rawBody).toString('utf8')); } catch { throw bad('Webhook body is not valid JSON'); }
    if (!evt || typeof evt.id !== 'string' || !evt.id || typeof evt.type !== 'string') throw bad('Webhook needs string id and type');

    const out = tx(() => {
      // Idempotency: provider event ids are unique. A second delivery changes nothing.
      const seen = stmt('SELECT outcome FROM payment_events WHERE id = ?').get(evt.id);
      if (seen) return { status: 200, body: { received: true, duplicate: true, outcome: seen.outcome } };

      const record = (orderId, amount, outcome) => stmt('INSERT INTO payment_events (id, order_id, type, amount, outcome, received_at) VALUES (?,?,?,?,?,?)')
        .run(evt.id, orderId || null, evt.type, amount ?? null, outcome, clock.now());

      if (evt.type !== 'payment.succeeded') {
        record(null, null, 'IGNORED_TYPE');
        return { status: 200, body: { received: true, ignored: true } };
      }
      const orderId = evt.data && evt.data.order_id;
      const amount = Number(evt.data && evt.data.amount);
      if (typeof orderId !== 'string' || !Number.isFinite(amount)) throw bad('data.order_id (string) and data.amount (number) are required');

      const o = stmt('SELECT * FROM orders WHERE id = ?').get(orderId);
      if (!o) { record(orderId, amount, 'UNKNOWN_ORDER'); return { status: 404, error: notFound('Order') }; }
      // amount must equal the order total (we also tolerate the provider sending minor units: total x 100)
      const matches = Math.abs(amount - o.total) < 0.005 || Math.abs(amount - o.total * 100) < 0.5;
      if (!matches) {
        record(orderId, amount, 'AMOUNT_MISMATCH');
        return { status: 422, error: new AppError(422, 'AMOUNT_MISMATCH', 'Payment amount does not match order total', { expected: o.total, received: amount }) };
      }
      const now = clock.now();
      if (o.payment_status === 'PAID' || o.payment_status === 'REFUND_DUE') {
        record(orderId, amount, 'ALREADY_PAID');
        return { status: 200, body: { received: true, order_id: orderId, payment_status: o.payment_status, already_paid: true } };
      }
      if (o.status === 'CANCELLED') {
        stmt("UPDATE orders SET payment_status='REFUND_DUE', paid_at=?, updated_at=? WHERE id=?").run(now, now, orderId);
        ctx.orders.recordEvent(orderId, 'PAYMENT_AFTER_CANCEL', { amount });
        record(orderId, amount, 'REFUND_DUE');
        return { status: 200, body: { received: true, order_id: orderId, payment_status: 'REFUND_DUE' } };
      }
      stmt("UPDATE orders SET payment_status='PAID', paid_at=?, updated_at=? WHERE id=?").run(now, now, orderId);
      ctx.orders.recordEvent(orderId, 'PAYMENT_SUCCEEDED', { amount, event_id: evt.id });
      if (config.autoAcceptOnPayment && o.status === 'PLACED') {
        stmt("UPDATE orders SET status='ACCEPTED', accepted_at=?, updated_at=? WHERE id=?").run(now, now, orderId);
        ctx.orders.recordEvent(orderId, 'STATUS_CHANGED', { from: 'PLACED', to: 'ACCEPTED', by: 'system' });
      }
      record(orderId, amount, 'APPLIED');
      return { status: 200, body: { received: true, order_id: orderId, payment_status: 'PAID' }, publish: orderId };
    });

    if (out.publish) ctx.tracking.publishOrder(out.publish, 'status');
    if (out.error) throw out.error;
    return out;
  }

  return { handleWebhook };
}

module.exports = { createPayments, sign, verifySignature };
