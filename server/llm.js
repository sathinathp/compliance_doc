'use strict';
// Optional AI adapter. Used for interpretation and field extraction only: output is schema-limited
// and can never set a check status, accept evidence or send anything.
const db = require('./lib/db'), { clock } = require('./lib/util'), P = require('./platform'), AiLog = require('./ai-log');
const PROVIDERS = {
  // DeepSeek returns 400 for a forced tool in thinking mode, so thinking is turned off.
  deepseek: { label: 'DeepSeek', url: 'https://api.deepseek.com/anthropic/v1/messages', model: 'deepseek-flash', env: 'DEEPSEEK_API_KEY', extra: { thinking: { type: 'disabled' } } },
  anthropic: { label: 'Claude (Anthropic)', url: 'https://api.anthropic.com/v1/messages', model: 'claude-haiku-4-5-20251001', pdf: true, env: 'ANTHROPIC_API_KEY' },
};
const errKey = (t) => `llmerr:${t}`;
// The AI is set on the server only (AEGIS_LLM_PROVIDER and the provider's key); workspaces cannot set it.
function config() {
  const wanted = process.env.AEGIS_LLM_PROVIDER;
  const hasKey = (name) => Object.hasOwn(PROVIDERS, name) && PROVIDERS[name].env && process.env[PROVIDERS[name].env];
  const name = hasKey(wanted) ? wanted : Object.keys(PROVIDERS).find(hasKey);
  return name ? { provider: name, key: process.env[PROVIDERS[name].env], source: 'environment' } : null;
}
// A second provider, set on the server with AEGIS_LLM_FALLBACK (for example deepseek), can answer when
// the main one fails: an outage, a rejected key, no credit, a timeout or an unusable reply.
function serverFallback(primary) {
  const name = process.env.AEGIS_LLM_FALLBACK;
  if (!primary || !name || name === primary.provider || !Object.hasOwn(PROVIDERS, name)) return null;
  const key = PROVIDERS[name].env && process.env[PROVIDERS[name].env];
  return key ? { provider: name, key, source: 'environment', fallback: true } : null;
}
// ---- Whether this workspace approved AI, and whether AI is paused.
// The AI runs behind Aegis: which companies and models it uses is set on the server and never shown to
// a workspace. An administrator approves AI once for the workspace, which covers the main service and
// its backup. Without that approval, or while AI is paused, nothing is sent and documents go to a person.
const approvalKey = (t) => `llmapproval:${t}`;
function approvals(t) {
  const r = db.get('SELECT v FROM meta WHERE k=?', approvalKey(t));
  try { if (r) return { ai: null, paused: null, ...JSON.parse(r.v) }; } catch {}
  return { ai: null, paused: null };
}
const writeApprovals = (t, a) => db.run('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', approvalKey(t), JSON.stringify(a));
const approved = (t) => !!approvals(t).ai;
const paused = (t) => !!approvals(t).paused;
const pausedWithProvider = (t) => paused(t) && !!config(t);
function setApproval(t, user, value) {
  if (typeof value !== 'boolean') throw new P.HttpError(400, 'Choose whether AI may be used.');
  const a = approvals(t);
  a.ai = value ? { by: user.name, at: clock.iso() } : null;
  writeApprovals(t, a);
}
function setPaused(t, user, value) {
  if (typeof value !== 'boolean') throw new P.HttpError(400, 'Choose whether AI is paused.');
  const a = approvals(t);
  a.paused = value ? { by: user.name, at: clock.iso() } : null;
  writeApprovals(t, a);
}
const chain = (t) => {
  const c = config(t);
  if (!c || paused(t) || !approved(t)) return [];
  return [c, serverFallback(c)].filter(Boolean);
};
const enabled = (t) => chain(t).length > 0;
const capsOf = (cfg) => ({ pdf: !!PROVIDERS[cfg.provider].pdf, images: true });
// True when any provider in the chain can take the file, so the main one failing still leaves a reader.
const supportsPdf = (t) => chain(t).some((c) => capsOf(c).pdf);
const supportsImages = (t) => chain(t).some((c) => capsOf(c).images);
const modelOf = (cfg) => (cfg.fallback ? process.env.AEGIS_LLM_FALLBACK_MODEL : process.env.AEGIS_LLM_MODEL) || PROVIDERS[cfg.provider].model;
// Newer Claude models always think and reject a forced tool, so they get tool_choice auto, a plain
// instruction to use the tool, and room for their thinking.
const thinksAlways = (model) => /^claude-(opus-5-5|sonnet-5-5|fable-5-[12]|mythos-5-[12])/.test(model);

function toolResult(out, name, schema) {
  const input = Array.isArray(out?.content) && out.content.find((block) => block?.type === 'tool_use' && block.name === name)?.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const fields = Object.entries(schema.properties).filter(([key, rule]) => Object.hasOwn(input, key)
    && typeof input[key] === rule.type && (rule.type !== 'number' || Number.isFinite(input[key]))
    && (!rule.enum || rule.enum.includes(input[key])));
  const result = Object.fromEntries(fields.map(([key]) => [key, input[key]]));
  return fields.length && (schema.required || []).every((key) => Object.hasOwn(result, key)) ? result : null;
}

async function request(t, cfg, system, userContent, name, schema, timeoutMs = 60000, meter = {}) {
  const p = PROVIDERS[cfg.provider];
  const destination = process.env.AEGIS_LLM_BASE_URL || p.url;
  const model = modelOf(cfg), thinks = thinksAlways(model);
  const body = { model, max_tokens: thinks ? 16000 : 1000, system: thinks ? `${system}\nAlways answer by calling the ${name} tool.` : system, messages: [{ role: 'user', content: userContent }], tools: [{ name, description: 'Record the structured result.', input_schema: schema }], tool_choice: thinks ? { type: 'auto' } : { type: 'tool', name }, ...p.extra };
  const res = await fetch(destination, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: { 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch((e) => { if (e.name === 'TimeoutError') throw e; throw new Error(`Could not reach ${p.label}. Check this server's internet access.`); });
  if (res.status === 401 || res.status === 403) throw new Error(`${p.label} rejected this API key.`);
  if (res.status === 402) throw new Error(`${p.label} reports insufficient balance on this account.`);
  if (!res.ok) {
    // The provider's own reason (for example "credit balance is too low") helps whoever fixes it.
    const why = await res.json().then((x) => x?.error?.message || (typeof x?.error === 'string' ? x.error : ''), () => '');
    throw new Error(`${p.label} returned an error (${res.status})${why ? `: ${String(why).replace(/\s+/g, ' ').slice(0, 160)}` : ''}.`);
  }
  const out = await res.json().catch(() => null);
  const result = toolResult(out, name, schema);
  if (!result) throw new Error(`${p.label} did not return the expected function response. Choose a model that supports function calling.`);
  const usage = out.usage || {};
  const tokens = (n) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  meter.input = tokens(usage.input_tokens);
  meter.output = tokens(usage.output_tokens);
  P.bump(t, 'llm_calls');
  P.bump(t, 'llm_input_tokens', meter.input);
  P.bump(t, 'llm_output_tokens', meter.output);
  return result;
}
const failureText = (cfg, e) => (e.name === 'TimeoutError' ? `${PROVIDERS[cfg.provider].label} timed out.` : e.message);
function recordError(t, message) {
  db.run('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', errKey(t), JSON.stringify({ message, at: clock.iso() }));
}
// Workspaces see plain words; which provider failed and why goes to the server log for the operator.
const operatorLog = (t, detail) => console.warn(`[ai] workspace ${t}: ${detail}`);
// Never throws. Tries the main provider, then the fallback. If both fail the work goes to human
// review, and the failure stays visible on the health page and in the audit log.
// userContent may be a function of what a provider can read ({ pdf, images }): it returns the blocks
// to send, or null when that provider cannot read the file, so it is skipped.
// log: what the call is for, for the AI call log ({ purpose, subject_type, subject_id, subject_name, about, actor }).
async function callTool(t, system, userContent, name, schema, { timeoutMs, log } = {}) {
  const failed = [], attempts = [];
  const entry = (outcome, extra) => log && AiLog.record(t, { ...log, outcome, attempts, ...extra });
  for (const cfg of chain(t)) {
    const content = typeof userContent === 'function' ? userContent(capsOf(cfg)) : userContent;
    if (!content) continue;
    const sent = AiLog.describe(content, log?.fixed_text), meter = {}, started = Date.now();
    try {
      const out = await request(t, cfg, system, content, name, schema, timeoutMs, meter);
      attempts.push({ provider: cfg.provider, model: modelOf(cfg), ok: true, ms: Date.now() - started });
      if (!failed.length) db.run('DELETE FROM meta WHERE k=?', errKey(t));
      else {
        const message = 'The main AI service did not answer, so the backup answered.';
        operatorLog(t, `${failed.join(' ')} ${PROVIDERS[cfg.provider].label} answered instead.`);
        if (lastError(t)?.message !== message) P.audit(t, 'AI_FALLBACK', 'AI engine', message);
        recordError(t, message);
      }
      entry(failed.length ? 'fallback' : 'answered', { provider: cfg.provider, model: modelOf(cfg), fallback: !!cfg.fallback, reason: failed.length ? 'The main AI service did not answer.' : null, sent_kind: sent.kind, sent_bytes: sent.bytes, duration_ms: Date.now() - started, input_tokens: meter.input, output_tokens: meter.output });
      return out;
    } catch (e) {
      failed.push(failureText(cfg, e));
      attempts.push({ provider: cfg.provider, model: modelOf(cfg), ok: false, ms: Date.now() - started, error: failureText(cfg, e) });
      if (attempts.length === 1) attempts.sent = sent;
    }
  }
  if (failed.length) {
    const message = 'The AI service did not answer.';
    operatorLog(t, failed.join(' '));
    recordError(t, message);
    P.audit(t, 'AI_ERROR', 'AI engine', `${message} Work continues through human review.`);
    const last = attempts.at(-1);
    entry('failed', { provider: last.provider, model: last.model, fallback: attempts.length > 1, reason: message, sent_kind: attempts.sent?.kind, sent_bytes: attempts.sent?.bytes, duration_ms: attempts.reduce((n, a) => n + a.ms, 0) });
  } else if (chain(t).length) entry('not_sent', { reason: 'The AI service cannot read this kind of file.' });
  return null;
}
// For callers that decide not to send at all (a blocked document type, the daily limit).
const heldBack = (t, log, outcome, reason) => log && AiLog.record(t, { ...log, outcome, reason });
function lastError(t) { const r = db.get('SELECT v FROM meta WHERE k=?', errKey(t)); return r ? JSON.parse(r.v) : null; }
// What a workspace may see: no provider, model, endpoint or key.
function status(t) {
  const c = config(t), a = approvals(t);
  return {
    configured: !!c, has_backup: !!serverFallback(c),
    approved: !!a.ai, approved_by: a.ai?.by || null, approved_at: a.ai?.at || null,
    paused: !!a.paused, paused_by: a.paused?.by || null, paused_at: a.paused?.at || null, active: chain(t).length > 0,
    last_error: lastError(t),
  };
}
module.exports = { PROVIDERS, enabled, supportsPdf, supportsImages, callTool, heldBack, pausedWithProvider, status, lastError, setApproval, setPaused };
