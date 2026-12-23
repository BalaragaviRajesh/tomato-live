'use strict';
const { haversine } = require('./geo');

// AI support. The agent can ONLY learn facts by calling these tools; the tools read real order data
// (authorised for the caller). If a tool returns nothing, the answer says so instead of guessing.
const TOOL_DEFS = [
  { name: 'find_my_orders', description: "List the caller's most recent orders (id, status). Use when the user did not give an order id.", input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_order_status', description: 'Current status, payment status, ETA and timestamps of an order.', input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
  { name: 'get_rider_location', description: 'Live position of the rider assigned to an order, how old the position is, and distance to the customer.', input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
  { name: 'get_order_timeline', description: 'Chronological events of an order (payment, status changes, rider offers).', input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
  { name: 'classify_delay', description: 'Rule-based analysis of whether and why an order is late, with evidence for each reason.', input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
];

const SYSTEM_PROMPT = `You are Tomato's customer support assistant.
Rules: (1) Every statement about an order must come from a tool result in this conversation. Never guess or invent a status, time, rider or reason.
(2) For "where is my order" call get_order_status (and get_rider_location if a rider is assigned). For "why is it late" call classify_delay and get_order_status.
(3) If the caller gave no order id, call find_my_orders first. If a tool returns an error or no data, say you could not find it.
(4) Be brief and friendly. Give times in minutes.`;

const mins = (s) => `${Math.max(1, Math.round(s / 60))} min`;

function createSupport(ctx) {
  const { stmt, clock, config } = ctx;

  function makeTools(actor) {
    const load = (id) => {
      if (typeof id !== 'string' || !id) return { error: 'order_id is required' };
      try { return { order: ctx.orders.getForUser(actor, id) }; } catch (e) { return { error: e.status === 403 ? 'You do not have access to this order' : 'Order not found' }; }
    };
    return {
      find_my_orders() {
        if (actor.role !== 'customer') return { error: 'order_id is required for this role' };
        const rows = stmt('SELECT id, status, total, created_at FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT 5').all(actor.id);
        return { orders: rows.map((r) => ({ order_id: r.id, status: r.status, total: r.total, placed_at: new Date(r.created_at).toISOString() })) };
      },
      get_order_status({ order_id }) {
        const { order: o, error } = load(order_id);
        if (error) return { error };
        const v = ctx.orders.view(o);
        return {
          order_id: o.id, status: o.status, payment_status: o.payment_status, total: o.total,
          rider_assigned: !!o.rider_id, eta_seconds: v.eta_seconds, eta_basis: v.eta_basis,
          placed_at: v.created_at, updated_at: v.updated_at, cancel_reason: o.cancel_reason,
        };
      },
      get_rider_location({ order_id }) {
        const { order: o, error } = load(order_id);
        if (error) return { error };
        if (!o.rider_id) return { rider_assigned: false, note: 'No rider has been assigned yet.' };
        const loc = ctx.locations.get(o.rider_id);
        if (!loc) return { rider_assigned: true, location_known: false, note: 'The rider has not shared a location yet.' };
        const v = ctx.orders.view(o);
        return {
          rider_assigned: true, location_known: true, rider_online: ctx.locations.isOnline(o.rider_id),
          location: { lat: loc.lat, lng: loc.lng }, seconds_since_update: Math.round((clock.now() - loc.ts) / 1000),
          distance_to_customer_m: Math.round(haversine(loc.lat, loc.lng, o.drop_lat, o.drop_lng)),
          eta_seconds: v.eta_seconds, eta_basis: v.eta_basis,
        };
      },
      get_order_timeline({ order_id }) {
        const { order: o, error } = load(order_id);
        if (error) return { error };
        return { events: ctx.orders.events(o.id).map((e) => ({ type: e.type, at: e.at, data: e.data })) };
      },
      classify_delay({ order_id }) {
        const { order: o, error } = load(order_id);
        if (error) return { error };
        const c = ctx.delay.classify(o);
        return { is_late: c.is_late, primary_reason: c.primary_reason, reasons: c.reasons.map((r) => ({ code: r.code, explanation: r.explanation, evidence: r.evidence })) };
      },
    };
  }

  // ---- Rule-based agent (always available; also the fallback for the LLM agent) -----------------------
  function detectIntent(q) {
    const s = q.toLowerCase();
    if (/\b(late|delay|delayed|slow|why|taking (so )?long|long time|stuck|still not)\b/.test(s)) return 'WHY_LATE';
    if (/\b(where|status|track|tracking|eta|arrive|arriving|how far|when|location)\b/.test(s)) return 'WHERE_IS_ORDER';
    return 'UNKNOWN';
  }

  function whereAnswer(st, rl) {
    const eta = st.eta_seconds != null && st.eta_seconds > 0 ? ` Estimated arrival in about ${mins(st.eta_seconds)}${st.eta_basis === 'estimate' ? ' (rough estimate)' : ''}.` : '';
    switch (st.status) {
      case 'PLACED': return st.payment_status === 'PAID'
        ? 'Your order is placed and paid. We are waiting for the restaurant to accept it.'
        : 'Your order is placed, but payment has not been confirmed yet. The restaurant cannot start until it is.';
      case 'ACCEPTED': return `The restaurant has accepted your order and is preparing it.${eta}`;
      case 'READY':
        if (!st.rider_assigned) return `Your food is ready and we are finding a rider.${eta}`;
        if (rl && rl.location_known) return `Your food is ready and a rider has been assigned. The rider is ${rl.distance_to_customer_m} m from you (position updated ${rl.seconds_since_update} s ago${rl.rider_online ? '' : ', rider currently offline'}).${eta}`;
        return `Your food is ready and a rider has been assigned, but we have no live position for them yet.${eta}`;
      case 'PICKED_UP':
        if (rl && rl.location_known) return `Your order has been picked up and is on its way. The rider is ${rl.distance_to_customer_m} m from you (updated ${rl.seconds_since_update} s ago${rl.rider_online ? '' : ', rider currently offline'}).${eta}`;
        return `Your order has been picked up and is on its way, but we have no live position right now.${eta}`;
      case 'DELIVERED': return `Your order was delivered${st.updated_at ? ` (last update ${st.updated_at})` : ''}.`;
      case 'CANCELLED': return `This order was cancelled${st.cancel_reason ? `: ${st.cancel_reason}` : ''}.`;
      default: return `The order status is ${st.status}.`;
    }
  }

  async function askRules(actor, question, orderId) {
    const tools = makeTools(actor);
    const calls = [];
    const call = (name, input = {}) => { const output = tools[name](input); calls.push({ name, input, output }); return output; };
    const intent = detectIntent(question);
    const base = { intent, source: 'rules', grounded: true };

    if (intent === 'UNKNOWN') {
      return { ...base, order_id: orderId || null, answer: 'I can tell you where your order is and why it might be late. Ask me something like "where is my order?" or "why is it late?".', tool_calls: calls };
    }
    let id = orderId;
    if (!id) {
      const mine = call('find_my_orders');
      if (mine.error) return { ...base, order_id: null, answer: 'Please tell me which order you mean (order_id).', tool_calls: calls };
      if (!mine.orders.length) return { ...base, order_id: null, answer: 'I could not find any orders on your account.', tool_calls: calls };
      const active = mine.orders.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status));
      id = (active || mine.orders[0]).order_id;
    }
    const st = call('get_order_status', { order_id: id });
    if (st.error) return { ...base, order_id: id, answer: `I could not look up that order: ${st.error}.`, tool_calls: calls };

    if (intent === 'WHERE_IS_ORDER') {
      const rl = st.rider_assigned && ['READY', 'PICKED_UP'].includes(st.status) ? call('get_rider_location', { order_id: id }) : null;
      return { ...base, order_id: id, status: st.status, answer: whereAnswer(st, rl), tool_calls: calls };
    }
    // WHY_LATE
    const d = call('classify_delay', { order_id: id });
    let answer;
    if (['DELIVERED', 'CANCELLED'].includes(st.status) && !d.is_late) answer = whereAnswer(st, null);
    else if (!d.is_late) answer = `I do not see a delay on this order right now. ${whereAnswer(st, null)}`;
    else answer = `Your order is running late. ${d.reasons.map((r) => r.explanation).join(' ')} ${st.eta_seconds > 0 ? `Current estimate: about ${mins(st.eta_seconds)}.` : ''}`.trim();
    return { ...base, order_id: id, status: st.status, delay: d, answer, tool_calls: calls };
  }

  // ---- LLM agent: same tools, model decides which to call ---------------------------------------------
  async function askLLM(actor, question, orderId) {
    const tools = makeTools(actor);
    const calls = [];
    const messages = [{ role: 'user', content: `${question}\n\n${orderId ? `order_id: ${orderId}` : '(no order_id given)'}` }];
    for (let i = 0; i < 6; i++) {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicApiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: config.supportModel, max_tokens: 600, system: SYSTEM_PROMPT, tools: TOOL_DEFS, messages }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
      const data = await res.json();
      if (data.stop_reason === 'tool_use') {
        messages.push({ role: 'assistant', content: data.content });
        const results = [];
        for (const block of data.content.filter((b) => b.type === 'tool_use')) {
          const fn = tools[block.name];
          const output = fn ? fn(block.input || {}) : { error: 'unknown tool' };
          calls.push({ name: block.name, input: block.input, output });
          results.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(output) });
        }
        messages.push({ role: 'user', content: results });
        continue;
      }
      const text = data.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (!calls.length) throw new Error('model answered without calling a tool'); // ungrounded => reject
      return { intent: detectIntent(question), source: 'llm', grounded: true, order_id: orderId || null, answer: text, tool_calls: calls };
    }
    throw new Error('LLM did not finish');
  }

  async function ask(actor, question, orderId) {
    if (config.anthropicApiKey) {
      try { return await askLLM(actor, question, orderId); } catch (err) {
        ctx.log && ctx.log.warn({ err: String(err) }, 'LLM support failed, using rule-based agent');
        const r = await askRules(actor, question, orderId);
        return { ...r, source: 'rules_fallback' };
      }
    }
    return askRules(actor, question, orderId);
  }

  return { ask, makeTools, TOOL_DEFS };
}

module.exports = { createSupport, TOOL_DEFS };
