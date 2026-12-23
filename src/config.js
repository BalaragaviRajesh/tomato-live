'use strict';
// All tunables live here and come from environment variables (see .env.example).
const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
const bool = (v, d = false) => (v === undefined ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

function loadConfig(e = process.env) {
  return {
    port: num(e.PORT, 3000),
    logLevel: e.LOG_LEVEL || 'info',
    dbPath: e.DB_PATH || './data/tomato.db',
    jwtSecret: e.JWT_SECRET || 'dev-only-change-me-in-production',
    jwtTtlSeconds: num(e.JWT_TTL_SECONDS, 60 * 60 * 24 * 30),

    // Payments (mock provider signs webhooks with this secret)
    webhookSecret: e.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    webhookToleranceS: num(e.WEBHOOK_TOLERANCE_S, 300),
    autoAcceptOnPayment: bool(e.AUTO_ACCEPT_ON_PAYMENT, false),

    // Test hooks (POST /api/eval/actors). Off unless explicitly enabled.
    enableEval: bool(e.ENABLE_EVAL, false),

    // Dispatch
    offerTtlMs: num(e.OFFER_TTL_MS, 30_000), // rider has 30 s to accept
    offlineAfterMs: num(e.OFFLINE_AFTER_MS, 60_000), // silent for 60 s => offline
    dispatchRadiusM: num(e.DISPATCH_RADIUS_M, 5_000),
    offerExcludeMs: num(e.OFFER_EXCLUDE_MS, 120_000), // do not re-offer to a rider who just let it expire
    dispatchRetryMs: num(e.DISPATCH_RETRY_MS, 2_000),
    dispatchGiveUpMs: num(e.DISPATCH_GIVE_UP_MS, 20 * 60_000),
    defaultCapacity: num(e.DEFAULT_RIDER_CAPACITY, 2),

    // ETA
    defaultSpeedMps: num(e.DEFAULT_SPEED_MPS, 6.9), // ~25 km/h
    roadFactor: num(e.ROAD_FACTOR, 1.3),

    // Delay classification thresholds (seconds)
    slaPaymentS: num(e.SLA_PAYMENT_S, 120),
    slaPrepS: num(e.SLA_PREP_S, 20 * 60),
    slaAssignS: num(e.SLA_ASSIGN_S, 60),
    slaPickupS: num(e.SLA_PICKUP_S, 10 * 60),
    slaTotalS: num(e.SLA_TOTAL_S, 45 * 60),

    // Rate limiting (requests per minute per caller). 0 disables.
    rateLimitPerMin: num(e.RATE_LIMIT_PER_MIN, 1200),

    // Seeded accounts
    adminEmail: e.ADMIN_EMAIL || 'admin@tomato.test',
    adminPassword: e.ADMIN_PASSWORD || 'admin123',
    seedDemo: bool(e.SEED_DEMO, true),

    // AI support. If ANTHROPIC_API_KEY is set the LLM drives the tool calls; otherwise a rule-based agent
    // uses the exact same tools.
    anthropicApiKey: e.ANTHROPIC_API_KEY || '',
    supportModel: e.SUPPORT_MODEL || 'claude-sonnet-5-5',
    runWorkers: true,
  };
}

module.exports = { loadConfig };
