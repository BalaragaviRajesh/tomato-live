'use strict';
// Durable job queue on the same database (transactional outbox pattern):
//  * a job is inserted in the SAME transaction that changes the order, so "order became READY" and
//    "dispatch job exists" can never disagree, even if the process dies in between;
//  * a single worker loop claims due jobs and runs handlers OUTSIDE any HTTP request;
//  * dedupe_key + partial unique index = at most one live job per key (e.g. one dispatch job per order).
// For several workers/instances swap for Redis (BullMQ) or SQS; handlers are already idempotent.
function createQueue(ctx) {
  const { stmt, tx, clock } = ctx;
  const handlers = new Map();
  let timer = null;
  let running = false;
  let kicked = false;
  let stopped = false;

  function enqueue(type, payload, { delayMs = 0, dedupeKey = null } = {}) {
    stmt(`INSERT OR IGNORE INTO jobs (type, payload_json, dedupe_key, run_at, created_at) VALUES (?,?,?,?,?)`)
      .run(type, JSON.stringify(payload), dedupeKey, clock.now() + delayMs, clock.now());
    // If a live job with this key already exists, make sure it is not scheduled later than requested.
    if (dedupeKey) {
      stmt(`UPDATE jobs SET run_at = MIN(run_at, ?) WHERE dedupe_key = ? AND status = 'PENDING'`).run(clock.now() + delayMs, dedupeKey);
    }
    kick();
  }

  function register(type, fn) { handlers.set(type, fn); }

  // Handler may return { retryInMs } to run the same job again later.
  function runOnce(limit = 100) {
    const due = tx(() => {
      const rows = stmt(`SELECT id, type, payload_json, attempts FROM jobs
                         WHERE status='PENDING' AND run_at <= ? ORDER BY run_at, id LIMIT ?`).all(clock.now(), limit);
      for (const r of rows) stmt(`UPDATE jobs SET status='RUNNING' WHERE id=?`).run(r.id);
      return rows;
    });
    for (const job of due) {
      let result;
      try {
        const fn = handlers.get(job.type);
        if (!fn) throw new Error(`no handler for ${job.type}`);
        result = fn(JSON.parse(job.payload_json), job) || {};
      } catch (err) {
        const attempts = job.attempts + 1;
        if (attempts >= 5) {
          stmt(`UPDATE jobs SET status='FAILED', attempts=?, last_error=? WHERE id=?`).run(attempts, String(err && err.stack || err), job.id);
        } else {
          stmt(`UPDATE jobs SET status='PENDING', attempts=?, run_at=?, last_error=? WHERE id=?`)
            .run(attempts, clock.now() + 500 * 2 ** attempts, String(err && err.message || err), job.id);
        }
        ctx.log && ctx.log.error({ err, job: job.type }, 'job failed');
        continue;
      }
      if (result.retryInMs != null) {
        stmt(`UPDATE jobs SET status='PENDING', run_at=?, attempts=attempts WHERE id=?`).run(clock.now() + result.retryInMs, job.id);
      } else {
        stmt(`UPDATE jobs SET status='DONE' WHERE id=?`).run(job.id);
      }
    }
    return due.length;
  }

  function tick() {
    if (running || stopped) return;
    running = true;
    try {
      let n;
      do { n = runOnce(); } while (n === 100); // drain bursts
    } finally { running = false; kicked = false; }
  }

  function kick() { // run soon, but outside the current call stack (never inside the HTTP handler)
    if (kicked) return;
    kicked = true;
    setImmediate(tick);
  }

  function start() { timer = setInterval(tick, 250); timer.unref(); }
  function stop() { stopped = true; if (timer) clearInterval(timer); timer = null; }

  const depth = () => stmt(`SELECT COUNT(*) AS n FROM jobs WHERE status IN ('PENDING','RUNNING')`).get().n;

  return { enqueue, register, runOnce, tick, start, stop, depth, kick };
}

module.exports = { createQueue };
