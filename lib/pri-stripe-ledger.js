'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_TOLERANCE_SECONDS = 300;
const MAX_CLIENT_CODE_LEN = 80;
const FETCH_TIMEOUT_MS = 8000;

const DEFAULT_PHASES = Object.freeze({
  1: { phaseIndex: 1, phaseLabel: 'Studio & Due Diligence', phaseProgressPct: 25 },
  2: { phaseIndex: 2, phaseLabel: 'Progetto & Permessi', phaseProgressPct: 50 },
  3: { phaseIndex: 3, phaseLabel: 'Cantiere & SAL', phaseProgressPct: 75 },
  4: { phaseIndex: 4, phaseLabel: 'Collaudo & Consegna', phaseProgressPct: 100 }
});

function round1(num) {
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 10) / 10;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  return Math.min(max, Math.max(min, rounded));
}

function toSafeNonNegInt(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n);
}

function cleanId(val) {
  if (typeof val !== 'string') return '';
  return val.trim().replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, MAX_CLIENT_CODE_LEN);
}

function extractStripeId(field) {
  if (typeof field === 'string') return cleanId(field);
  if (field && typeof field === 'object' && typeof field.id === 'string') return cleanId(field.id);
  return '';
}

function cleanText(val, maxLen = 140) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

function normalizePhase(phaseIndexRaw, phaseLabelRaw, phaseProgressRaw) {
  const idx = clampInt(phaseIndexRaw, 1, 4, 1);
  const def = DEFAULT_PHASES[idx];
  const label = cleanText(phaseLabelRaw, 80) || def.phaseLabel;
  const pct = phaseProgressRaw !== undefined && phaseProgressRaw !== null && phaseProgressRaw !== '' && Number.isFinite(Number(phaseProgressRaw))
    ? clampInt(phaseProgressRaw, 0, 100, def.phaseProgressPct)
    : def.phaseProgressPct;
  return { phaseIndex: idx, phaseLabel: label, phaseProgressPct: pct };
}

function computeTxStatus(grossCents, refundedCents) {
  const gross = toSafeNonNegInt(grossCents);
  const refunded = toSafeNonNegInt(refundedCents);
  if (refunded <= 0) return 'paid';
  if (refunded >= gross) return 'refunded';
  return 'partial_refund';
}

/**
 * Verifica firma crittografica `Stripe-Signature` con `timingSafeEqual` e finestra anti-replay.
 * Fail-closed: se `webhookSecret` manca restituisce `503`.
 */
function verifyStripeSignature(rawBody, signatureHeader, webhookSecret, nowSeconds = Math.floor(Date.now() / 1000), toleranceSeconds = DEFAULT_TOLERANCE_SECONDS) {
  const secret = typeof webhookSecret === 'string' ? webhookSecret.trim() : '';
  if (!secret) {
    return { ok: false, status: 503, code: 'MISSING_WEBHOOK_SECRET', error: 'STRIPE_WEBHOOK_SECRET non configurato' };
  }

  const headerStr = typeof signatureHeader === 'string' ? signatureHeader.trim() : '';
  if (!headerStr) {
    return { ok: false, status: 400, code: 'MISSING_SIGNATURE', error: 'Header Stripe-Signature mancante' };
  }

  const rawBuf = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(typeof rawBody === 'string' ? rawBody : '', 'utf8');

  let timestamp = null;
  const signatures = [];

  for (const part of headerStr.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't' && /^\d+$/.test(v)) {
      timestamp = Number(v);
    } else if (k === 'v1' && /^[a-f0-9]{64}$/i.test(v)) {
      signatures.push(v.toLowerCase());
    }
  }

  if (!Number.isSafeInteger(timestamp) || signatures.length === 0) {
    return { ok: false, status: 400, code: 'MALFORMED_SIGNATURE', error: 'Formato Stripe-Signature non valido' };
  }

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, status: 400, code: 'TIMESTAMP_EXPIRED', error: 'Timestamp Stripe-Signature fuori finestra anti-replay' };
  }

  const signedPayload = Buffer.concat([
    Buffer.from(`${timestamp}.`, 'utf8'),
    rawBuf
  ]);
  const expectedDigest = crypto.createHmac('sha256', secret).update(signedPayload).digest();

  let matched = false;
  for (const hexSig of signatures) {
    const providedDigest = Buffer.from(hexSig, 'hex');
    if (providedDigest.length === expectedDigest.length && crypto.timingSafeEqual(providedDigest, expectedDigest)) {
      matched = true;
      break;
    }
  }

  if (!matched) {
    return { ok: false, status: 400, code: 'INVALID_SIGNATURE', error: 'Firma Stripe-Signature non valida' };
  }

  return { ok: true, timestamp };
}

/**
 * Firma un token HMAC-SHA256 per accesso autenticato Area Clienti PRI (scoped per clientCode).
 */
function signClientToken(clientCode, secret, ttlSeconds = 86400, nowMs = Date.now()) {
  const cleanClient = cleanId(clientCode);
  const cleanSecret = typeof secret === 'string' ? secret.trim() : '';
  if (!cleanClient || !cleanSecret) {
    throw new Error('clientCode e secret obbligatori per signClientToken');
  }
  const payload = {
    sub: 'pri-client',
    clientCode: cleanClient,
    iat: nowMs,
    exp: nowMs + Math.max(60, Number(ttlSeconds) || 86400) * 1000
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', cleanSecret).update(body, 'utf8').digest('base64url');
  return `${body}.${sig}`;
}

/**
 * Verifica token HMAC-SHA256 lato server (timing-safe, fail-closed se secret assente).
 */
function verifyClientToken(token, secret, nowMs = Date.now()) {
  const cleanSecret = typeof secret === 'string' ? secret.trim() : '';
  if (!cleanSecret) {
    return { ok: false, status: 503, code: 'MISSING_TOKEN_SECRET', error: 'PRI_CLIENT_TOKEN_SECRET non configurato' };
  }
  const rawToken = typeof token === 'string' ? token.trim() : '';
  if (!rawToken) {
    return { ok: false, status: 401, code: 'MISSING_TOKEN', error: 'Token cliente mancante' };
  }
  const parts = rawToken.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, status: 401, code: 'INVALID_TOKEN', error: 'Token cliente non valido' };
  }
  const expectedDigest = crypto.createHmac('sha256', cleanSecret).update(parts[0], 'utf8').digest();
  let providedDigest;
  try {
    providedDigest = Buffer.from(parts[1], 'base64url');
  } catch (_) {
    return { ok: false, status: 401, code: 'INVALID_TOKEN', error: 'Token cliente non decodificabile' };
  }
  if (providedDigest.length !== expectedDigest.length || !crypto.timingSafeEqual(providedDigest, expectedDigest)) {
    return { ok: false, status: 401, code: 'INVALID_TOKEN', error: 'Firma token cliente non valida' };
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch (_) {
    return { ok: false, status: 401, code: 'INVALID_TOKEN', error: 'Payload token non valido' };
  }
  if (
    !parsed ||
    parsed.sub !== 'pri-client' ||
    typeof parsed.clientCode !== 'string' ||
    !cleanId(parsed.clientCode) ||
    !Number.isFinite(parsed.iat) ||
    !Number.isFinite(parsed.exp)
  ) {
    return { ok: false, status: 401, code: 'INVALID_TOKEN', error: 'Campi token mancanti' };
  }
  if (parsed.exp <= nowMs || parsed.iat > nowMs + 5000) {
    return { ok: false, status: 401, code: 'EXPIRED_TOKEN', error: 'Token cliente scaduto' };
  }
  return { ok: true, clientCode: cleanId(parsed.clientCode), iat: parsed.iat, exp: parsed.exp };
}

function isoFromStripeCreated(createdUnix, fallbackIso) {
  if (Number.isFinite(Number(createdUnix)) && Number(createdUnix) > 0) {
    return new Date(Number(createdUnix) * 1000).toISOString();
  }
  return fallbackIso || new Date().toISOString();
}

/**
 * Converte un evento Stripe validato in una mutazione deterministica per il ledger PRI.
 */
function parseStripeEventToMutation(event) {
  if (!event || typeof event !== 'object' || typeof event.id !== 'string' || typeof event.type !== 'string') {
    return { kind: 'invalid', reason: 'Evento Stripe privo di id o type' };
  }

  const eventId = cleanId(event.id);
  const eventType = cleanText(event.type, 80);
  const obj = event.data && event.data.object && typeof event.data.object === 'object'
    ? event.data.object
    : null;

  if (!eventId || !obj) {
    return { kind: 'ignored', eventId, eventType, reason: 'Oggetto evento mancante' };
  }

  const meta = (obj.metadata && typeof obj.metadata === 'object') ? obj.metadata : {};
  const occurredAt = isoFromStripeCreated(obj.created || event.created);
  const currency = cleanText(String(obj.currency || 'eur').toLowerCase(), 10) || 'eur';

  if (eventType === 'checkout.session.completed') {
    if (obj.payment_status !== 'paid') {
      return { kind: 'ignored', eventId, eventType, reason: 'Sessione checkout non pagata (payment_status !== paid)' };
    }
    const clientCode = cleanId(meta.client_code || meta.cliente_id || obj.client_reference_id || '');
    if (!clientCode) {
      return { kind: 'ignored', eventId, eventType, reason: 'client_code mancante su checkout.session' };
    }
    const grossCents = toSafeNonNegInt(obj.amount_total);
    const paymentIntentId = extractStripeId(obj.payment_intent);
    const checkoutSessionId = extractStripeId(obj.id);
    const invoiceId = extractStripeId(obj.invoice);
    const txKey = paymentIntentId ? `pi:${paymentIntentId}` : (invoiceId ? `inv:${invoiceId}` : `cs:${checkoutSessionId || eventId}`);
    const hasExplicitProject = Boolean(cleanId(meta.project_id || meta.progetto_id || ''));
    const projectId = cleanId(meta.project_id || meta.progetto_id || '') || 'default';
    const projectName = cleanText(meta.project_name || meta.progetto_nome || '') || 'Commessa Toscan Costruzioni';
    const hasExplicitPhase = meta.phase_index !== undefined || meta.phase_label !== undefined || meta.phase_progress_pct !== undefined;
    const phase = normalizePhase(meta.phase_index, meta.phase_label, meta.phase_progress_pct);

    return {
      kind: 'payment',
      eventId,
      eventType,
      txKey,
      clientCode,
      clientName: cleanText(meta.client_name || (obj.customer_details && obj.customer_details.name) || ''),
      customerEmail: cleanText((obj.customer_details && obj.customer_details.email) || obj.customer_email || ''),
      projectId,
      projectName,
      hasExplicitProject,
      hasExplicitPhase,
      phase,
      projectBudgetCents: toSafeNonNegInt(meta.project_budget_cents),
      totalBudgetCents: toSafeNonNegInt(meta.total_budget_cents),
      totalPortfolioCents: toSafeNonNegInt(meta.total_portfolio_cents),
      paymentIntentId,
      checkoutSessionId,
      invoiceId,
      chargeId: '',
      currency,
      grossCents,
      occurredAt
    };
  }

  if (eventType === 'payment_intent.succeeded') {
    const clientCode = cleanId(meta.client_code || meta.cliente_id || '');
    if (!clientCode) {
      return { kind: 'ignored', eventId, eventType, reason: 'client_code mancante su payment_intent' };
    }
    const grossCents = toSafeNonNegInt(obj.amount_received !== undefined ? obj.amount_received : obj.amount);
    const paymentIntentId = extractStripeId(obj.id);
    const invoiceId = extractStripeId(obj.invoice);
    const chargeId = extractStripeId(obj.latest_charge);
    const txKey = paymentIntentId ? `pi:${paymentIntentId}` : `ev:${eventId}`;
    const hasExplicitProject = Boolean(cleanId(meta.project_id || meta.progetto_id || ''));
    const projectId = cleanId(meta.project_id || meta.progetto_id || '') || 'default';
    const projectName = cleanText(meta.project_name || meta.progetto_nome || '') || 'Commessa Toscan Costruzioni';
    const hasExplicitPhase = meta.phase_index !== undefined || meta.phase_label !== undefined || meta.phase_progress_pct !== undefined;
    const phase = normalizePhase(meta.phase_index, meta.phase_label, meta.phase_progress_pct);

    return {
      kind: 'payment',
      eventId,
      eventType,
      txKey,
      clientCode,
      clientName: cleanText(meta.client_name || ''),
      customerEmail: cleanText(obj.receipt_email || ''),
      projectId,
      projectName,
      hasExplicitProject,
      hasExplicitPhase,
      phase,
      projectBudgetCents: toSafeNonNegInt(meta.project_budget_cents),
      totalBudgetCents: toSafeNonNegInt(meta.total_budget_cents),
      totalPortfolioCents: toSafeNonNegInt(meta.total_portfolio_cents),
      paymentIntentId,
      checkoutSessionId: '',
      invoiceId,
      chargeId,
      currency,
      grossCents,
      occurredAt
    };
  }

  if (eventType === 'invoice.paid') {
    const subMeta = (obj.parent && obj.parent.subscription_details && obj.parent.subscription_details.metadata) || {};
    const mergedMeta = Object.assign({}, subMeta, meta);
    const clientCode = cleanId(mergedMeta.client_code || mergedMeta.cliente_id || '');
    if (!clientCode) {
      return { kind: 'ignored', eventId, eventType, reason: 'client_code mancante su invoice.paid' };
    }
    const grossCents = toSafeNonNegInt(obj.amount_paid);
    const paymentIntentId = extractStripeId(obj.payment_intent);
    const invoiceId = extractStripeId(obj.id);
    const chargeId = extractStripeId(obj.charge);
    const txKey = paymentIntentId ? `pi:${paymentIntentId}` : `inv:${invoiceId || eventId}`;
    const hasExplicitProject = Boolean(cleanId(mergedMeta.project_id || mergedMeta.progetto_id || ''));
    const projectId = cleanId(mergedMeta.project_id || mergedMeta.progetto_id || '') || 'default';
    const projectName = cleanText(mergedMeta.project_name || mergedMeta.progetto_nome || '') || 'Commessa Toscan Costruzioni';
    const hasExplicitPhase = mergedMeta.phase_index !== undefined || mergedMeta.phase_label !== undefined || mergedMeta.phase_progress_pct !== undefined;
    const phase = normalizePhase(mergedMeta.phase_index, mergedMeta.phase_label, mergedMeta.phase_progress_pct);

    return {
      kind: 'payment',
      eventId,
      eventType,
      txKey,
      clientCode,
      clientName: cleanText(mergedMeta.client_name || obj.customer_name || ''),
      customerEmail: cleanText(obj.customer_email || ''),
      projectId,
      projectName,
      hasExplicitProject,
      hasExplicitPhase,
      phase,
      projectBudgetCents: toSafeNonNegInt(mergedMeta.project_budget_cents),
      totalBudgetCents: toSafeNonNegInt(mergedMeta.total_budget_cents),
      totalPortfolioCents: toSafeNonNegInt(mergedMeta.total_portfolio_cents),
      paymentIntentId,
      checkoutSessionId: '',
      invoiceId,
      chargeId,
      currency,
      grossCents,
      occurredAt
    };
  }

  if (eventType === 'charge.refunded') {
    const paymentIntentId = extractStripeId(obj.payment_intent);
    const chargeId = extractStripeId(obj.id);
    const invoiceId = extractStripeId(obj.invoice);
    const txKey = paymentIntentId ? `pi:${paymentIntentId}` : `ch:${chargeId || eventId}`;
    const clientCode = cleanId(meta.client_code || meta.cliente_id || '');
    const projectId = cleanId(meta.project_id || meta.progetto_id || '');
    return {
      kind: 'refund',
      eventId,
      eventType,
      txKey,
      paymentIntentId,
      chargeId,
      invoiceId,
      clientCode,
      projectId,
      refundedCents: toSafeNonNegInt(obj.amount_refunded),
      grossCents: toSafeNonNegInt(obj.amount),
      currency,
      occurredAt
    };
  }

  return { kind: 'ignored', eventId, eventType, reason: 'Evento non pertinente al ledger PRI' };
}

function buildMonthlyFlow(transactions, nowDate = new Date()) {
  const byMonth = new Map();
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() - i, 1));
    const ym = d.toISOString().slice(0, 7);
    const label = d.toLocaleDateString('it-IT', { month: 'short', year: '2-digit', timeZone: 'UTC' });
    byMonth.set(ym, { month: ym, label, paidCents: 0, refundedCents: 0, netCents: 0 });
  }

  for (const tx of transactions) {
    const ym = String(tx.occurredAt || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) continue;
    if (!byMonth.has(ym)) {
      const [y, m] = ym.split('-').map(Number);
      const d = new Date(Date.UTC(y, m - 1, 1));
      const label = d.toLocaleDateString('it-IT', { month: 'short', year: '2-digit', timeZone: 'UTC' });
      byMonth.set(ym, { month: ym, label, paidCents: 0, refundedCents: 0, netCents: 0 });
    }
    const bucket = byMonth.get(ym);
    const gross = toSafeNonNegInt(tx.grossCents);
    const refunded = toSafeNonNegInt(tx.refundedCents);
    const net = Math.max(0, gross - refunded);
    bucket.paidCents += gross;
    bucket.refundedCents += refunded;
    bucket.netCents += net;
  }

  return Array.from(byMonth.values()).sort((a, b) => a.month.localeCompare(b.month));
}

function computeClientLedgerSummary(clientRecord, projectRecords, txRecords, options = {}) {
  const clientCode = cleanId(clientRecord.clientCode);
  const cleanProjects = new Map();
  for (const p of projectRecords || []) {
    const pid = cleanId(p.projectId) || 'default';
    cleanProjects.set(pid, {
      projectId: pid,
      projectName: cleanText(p.projectName) || pid,
      budgetCents: toSafeNonNegInt(p.budgetCents),
      ...normalizePhase(p.phaseIndex, p.phaseLabel, p.phaseProgressPct)
    });
  }

  const paidByProject = new Map();
  let paidCents = 0;

  const sortedTxs = (txRecords || []).slice().sort((a, b) => {
    return String(b.occurredAt || '').localeCompare(String(a.occurredAt || ''));
  });

  const normalizedTxs = [];
  for (const tx of sortedTxs) {
    const cur = String(tx.currency || 'eur').toLowerCase();
    if (cur !== 'eur') continue;

    const grossCents = toSafeNonNegInt(tx.grossCents);
    const refundedCents = toSafeNonNegInt(tx.refundedCents);
    const netCents = Math.max(0, grossCents - refundedCents);
    const pid = cleanId(tx.projectId) || 'default';

    paidCents += netCents;
    paidByProject.set(pid, (paidByProject.get(pid) || 0) + netCents);

    if (!cleanProjects.has(pid)) {
      cleanProjects.set(pid, {
        projectId: pid,
        projectName: cleanText(tx.projectName) || 'Commessa Toscan Costruzioni',
        budgetCents: 0,
        ...DEFAULT_PHASES[1]
      });
    }

    normalizedTxs.push({
      id: tx.txKey,
      projectId: pid,
      projectName: cleanProjects.get(pid).projectName,
      eventType: tx.eventType,
      grossCents,
      refundedCents,
      netCents,
      currency: cur,
      status: computeTxStatus(grossCents, refundedCents),
      occurredAt: tx.occurredAt
    });
  }

  let projectBudgetSum = 0;
  for (const proj of cleanProjects.values()) {
    projectBudgetSum += proj.budgetCents;
  }

  const totalBudgetCents = Math.max(
    toSafeNonNegInt(clientRecord.totalBudgetCents),
    projectBudgetSum
  );
  const remainingCents = Math.max(0, totalBudgetCents - paidCents);

  const declaredPortfolio = toSafeNonNegInt(clientRecord.totalPortfolioCents);
  const totalPortfolioCents = declaredPortfolio > 0
    ? Math.max(declaredPortfolio, paidCents)
    : (totalBudgetCents > 0 ? Math.max(totalBudgetCents, paidCents) : paidCents);

  const unallocatedCents = Math.max(0, totalPortfolioCents - paidCents);
  const unallocatedSharePct = totalPortfolioCents > 0
    ? round1((unallocatedCents / totalPortfolioCents) * 100)
    : 0;

  if (
    cleanProjects.size > 1 &&
    cleanProjects.has('default') &&
    (paidByProject.get('default') || 0) === 0 &&
    cleanProjects.get('default').budgetCents === 0
  ) {
    cleanProjects.delete('default');
  }

  const allocations = Array.from(cleanProjects.values()).map(proj => {
    const pPaid = paidByProject.get(proj.projectId) || 0;
    const sharePct = totalPortfolioCents > 0
      ? round1((pPaid / totalPortfolioCents) * 100)
      : 0;
    return {
      kind: 'project',
      projectId: proj.projectId,
      projectName: proj.projectName,
      paidCents: pPaid,
      budgetCents: proj.budgetCents,
      remainingCents: Math.max(0, proj.budgetCents - pPaid),
      portfolioSharePct: sharePct,
      phaseIndex: proj.phaseIndex,
      phaseLabel: proj.phaseLabel,
      phaseProgressPct: proj.phaseProgressPct,
      source: 'Stripe Ledger'
    };
  });

  const milestones = allocations.map(a => ({
    projectId: a.projectId,
    projectName: a.projectName,
    phaseIndex: a.phaseIndex,
    phaseLabel: a.phaseLabel,
    phaseProgressPct: a.phaseProgressPct,
    paidCents: a.paidCents,
    status: a.phaseIndex >= 4 ? 'completed' : (a.paidCents > 0 ? 'in_progress' : 'pending')
  }));

  const monthlyFlow = buildMonthlyFlow(normalizedTxs, options.nowDate || new Date());

  return {
    authenticated: true,
    clientCode,
    clientName: cleanText(clientRecord.clientName) || clientCode,
    currency: 'eur',
    paidCents,
    remainingCents,
    totalBudgetCents,
    totalPortfolioCents,
    unallocatedCents,
    unallocatedSharePct,
    allocations,
    milestones,
    monthlyFlow,
    transactions: normalizedTxs,
    lastUpdatedAt: clientRecord.updatedAt || new Date().toISOString(),
    stripeConfigured: Boolean(options.stripeConfigured),
    storageMode: options.storageMode || 'local_file'
  };
}

function findMatchingMemoryTransaction(transactionsMap, mutation) {
  if (transactionsMap[mutation.txKey]) return transactionsMap[mutation.txKey];
  const all = Object.values(transactionsMap);
  return all.find(t =>
    (mutation.paymentIntentId && t.paymentIntentId === mutation.paymentIntentId) ||
    (mutation.checkoutSessionId && t.checkoutSessionId === mutation.checkoutSessionId) ||
    (mutation.invoiceId && t.invoiceId === mutation.invoiceId) ||
    (mutation.chargeId && t.chargeId === mutation.chargeId)
  ) || null;
}

/**
 * Store in-memory deterministico e idempotente (supporta rimborsi out-of-order e cross-event dedup).
 */
function createMemoryLedgerStore(initialData = null) {
  const state = initialData && typeof initialData === 'object'
    ? {
        clients: Object.assign({}, initialData.clients || {}),
        projects: Object.assign({}, initialData.projects || {}),
        transactions: Object.assign({}, initialData.transactions || {}),
        processedEvents: Object.assign({}, initialData.processedEvents || {}),
        pendingRefunds: Object.assign({}, initialData.pendingRefunds || {})
      }
    : {
        clients: {},
        projects: {},
        transactions: {},
        processedEvents: {},
        pendingRefunds: {}
      };

  function ensureClient(clientCode, patch = {}) {
    const code = cleanId(clientCode);
    if (!code) return null;
    const prev = state.clients[code] || {
      clientCode: code,
      clientName: code,
      email: '',
      totalBudgetCents: 0,
      totalPortfolioCents: 0,
      updatedAt: new Date().toISOString()
    };
    const next = {
      clientCode: code,
      clientName: cleanText(patch.clientName) || prev.clientName,
      email: cleanText(patch.email) || prev.email,
      totalBudgetCents: Math.max(prev.totalBudgetCents || 0, toSafeNonNegInt(patch.totalBudgetCents)),
      totalPortfolioCents: Math.max(prev.totalPortfolioCents || 0, toSafeNonNegInt(patch.totalPortfolioCents)),
      updatedAt: patch.updatedAt || new Date().toISOString()
    };
    state.clients[code] = next;
    return next;
  }

  function ensureProject(clientCode, projectId, patch = {}) {
    const code = cleanId(clientCode);
    const pid = cleanId(projectId) || 'default';
    const key = `${code}::${pid}`;
    const prev = state.projects[key] || {
      clientCode: code,
      projectId: pid,
      projectName: cleanText(patch.projectName) || 'Commessa Toscan Costruzioni',
      budgetCents: 0,
      ...DEFAULT_PHASES[1]
    };
    const nextPhase = patch.phase
      ? normalizePhase(patch.phase.phaseIndex, patch.phase.phaseLabel, patch.phase.phaseProgressPct)
      : { phaseIndex: prev.phaseIndex, phaseLabel: prev.phaseLabel, phaseProgressPct: prev.phaseProgressPct };

    const next = {
      clientCode: code,
      projectId: pid,
      projectName: (patch.projectName && patch.projectName !== 'Commessa Toscan Costruzioni')
        ? cleanText(patch.projectName)
        : prev.projectName,
      budgetCents: Math.max(prev.budgetCents || 0, toSafeNonNegInt(patch.budgetCents)),
      phaseIndex: nextPhase.phaseIndex,
      phaseLabel: nextPhase.phaseLabel,
      phaseProgressPct: nextPhase.phaseProgressPct
    };
    state.projects[key] = next;
    return next;
  }

  return {
    mode: 'memory',
    getStateSnapshot() {
      return JSON.parse(JSON.stringify(state));
    },
    async upsertClient(clientCode, data = {}) {
      return ensureClient(clientCode, data);
    },
    async upsertProject(clientCode, projectId, data = {}) {
      ensureClient(clientCode);
      const phase = (data.phaseIndex || data.phaseLabel || data.phaseProgressPct !== undefined)
        ? normalizePhase(data.phaseIndex, data.phaseLabel, data.phaseProgressPct)
        : null;
      return ensureProject(clientCode, projectId, {
        projectName: data.projectName,
        budgetCents: data.budgetCents,
        phase
      });
    },
    async applyStripeEvent(event) {
      const mutation = parseStripeEventToMutation(event);
      if (mutation.kind === 'invalid') {
        return { ok: false, status: 400, error: mutation.reason };
      }
      if (state.processedEvents[mutation.eventId]) {
        return {
          ok: true,
          duplicate: true,
          eventId: mutation.eventId,
          clientCode: state.processedEvents[mutation.eventId].clientCode || ''
        };
      }
      if (mutation.kind === 'ignored') {
        state.processedEvents[mutation.eventId] = {
          eventId: mutation.eventId,
          eventType: mutation.eventType,
          clientCode: '',
          processedAt: new Date().toISOString()
        };
        return { ok: true, duplicate: false, ignored: true, eventId: mutation.eventId };
      }

      if (mutation.kind === 'payment') {
        ensureClient(mutation.clientCode, {
          clientName: mutation.clientName,
          email: mutation.customerEmail,
          totalBudgetCents: mutation.totalBudgetCents,
          totalPortfolioCents: mutation.totalPortfolioCents,
          updatedAt: new Date().toISOString()
        });

        const prevTx = findMatchingMemoryTransaction(state.transactions, mutation);
        const effectiveProjectId = (prevTx && prevTx.projectId && prevTx.projectId !== 'default' && !mutation.hasExplicitProject)
          ? prevTx.projectId
          : mutation.projectId;
        const effectiveProjectName = (prevTx && prevTx.projectName && prevTx.projectId !== 'default' && !mutation.hasExplicitProject)
          ? prevTx.projectName
          : mutation.projectName;

        ensureProject(mutation.clientCode, effectiveProjectId, {
          projectName: effectiveProjectName,
          budgetCents: mutation.projectBudgetCents,
          phase: mutation.hasExplicitPhase ? mutation.phase : null
        });

        // Verifica eventuali rimborsi arrivati prima del pagamento (out-of-order: per chiave, paymentIntentId o chargeId)
        let pendingRefundCents = 0;
        const pendingKeys = new Set([
          mutation.paymentIntentId ? `pi:${mutation.paymentIntentId}` : '',
          mutation.chargeId ? `ch:${mutation.chargeId}` : '',
          mutation.txKey
        ].filter(Boolean));
        for (const [pk, pr] of Object.entries(state.pendingRefunds)) {
          if (
            pendingKeys.has(pk) ||
            (mutation.paymentIntentId && pr.paymentIntentId === mutation.paymentIntentId) ||
            (mutation.chargeId && pr.chargeId === mutation.chargeId)
          ) {
            pendingRefundCents = Math.max(pendingRefundCents, toSafeNonNegInt(pr.refundedCents));
            delete state.pendingRefunds[pk];
          }
        }

        if (!prevTx) {
          state.transactions[mutation.txKey] = {
            txKey: mutation.txKey,
            clientCode: mutation.clientCode,
            projectId: effectiveProjectId,
            projectName: effectiveProjectName,
            stripeEventId: mutation.eventId,
            paymentIntentId: mutation.paymentIntentId,
            chargeId: mutation.chargeId,
            checkoutSessionId: mutation.checkoutSessionId,
            invoiceId: mutation.invoiceId,
            eventType: mutation.eventType,
            currency: mutation.currency,
            grossCents: mutation.grossCents,
            refundedCents: pendingRefundCents,
            occurredAt: mutation.occurredAt
          };
        } else {
          prevTx.grossCents = Math.max(prevTx.grossCents, mutation.grossCents);
          prevTx.refundedCents = Math.max(prevTx.refundedCents || 0, pendingRefundCents);
          if (prevTx.projectId === 'default' && mutation.hasExplicitProject) {
            prevTx.projectId = effectiveProjectId;
            prevTx.projectName = effectiveProjectName;
          }
          if (mutation.paymentIntentId && !prevTx.paymentIntentId) prevTx.paymentIntentId = mutation.paymentIntentId;
          if (mutation.chargeId && !prevTx.chargeId) prevTx.chargeId = mutation.chargeId;
          if (mutation.checkoutSessionId && !prevTx.checkoutSessionId) prevTx.checkoutSessionId = mutation.checkoutSessionId;
          if (mutation.invoiceId && !prevTx.invoiceId) prevTx.invoiceId = mutation.invoiceId;
        }

        state.processedEvents[mutation.eventId] = {
          eventId: mutation.eventId,
          eventType: mutation.eventType,
          clientCode: mutation.clientCode,
          processedAt: new Date().toISOString()
        };

        return {
          ok: true,
          duplicate: false,
          eventId: mutation.eventId,
          clientCode: mutation.clientCode,
          txKey: prevTx ? prevTx.txKey : mutation.txKey
        };
      }

      if (mutation.kind === 'refund') {
        const targetTx = findMatchingMemoryTransaction(state.transactions, mutation);
        let resolvedClientCode = mutation.clientCode;

        if (targetTx) {
          resolvedClientCode = targetTx.clientCode;
          targetTx.refundedCents = Math.max(targetTx.refundedCents || 0, mutation.refundedCents);
          if (mutation.chargeId && !targetTx.chargeId) targetTx.chargeId = mutation.chargeId;
          if (mutation.paymentIntentId && !targetTx.paymentIntentId) targetTx.paymentIntentId = mutation.paymentIntentId;
          ensureClient(resolvedClientCode, { updatedAt: new Date().toISOString() });
        } else {
          // Rimborso out-of-order: bufferizzato per chiave cosi verra applicato appena arriva il pagamento
          const rKey = mutation.paymentIntentId
            ? `pi:${mutation.paymentIntentId}`
            : (mutation.chargeId ? `ch:${mutation.chargeId}` : mutation.txKey);
          const prevPend = state.pendingRefunds[rKey];
          state.pendingRefunds[rKey] = {
            refundKey: rKey,
            paymentIntentId: mutation.paymentIntentId,
            chargeId: mutation.chargeId,
            refundedCents: Math.max(prevPend ? prevPend.refundedCents : 0, mutation.refundedCents),
            occurredAt: mutation.occurredAt
          };
        }

        state.processedEvents[mutation.eventId] = {
          eventId: mutation.eventId,
          eventType: mutation.eventType,
          clientCode: resolvedClientCode,
          processedAt: new Date().toISOString()
        };

        return {
          ok: true,
          duplicate: false,
          eventId: mutation.eventId,
          clientCode: resolvedClientCode,
          txKey: targetTx ? targetTx.txKey : mutation.txKey
        };
      }

      return { ok: true, duplicate: false, ignored: true, eventId: mutation.eventId };
    },
    async getClientSummary(clientCode, options = {}) {
      const code = cleanId(clientCode);
      const client = state.clients[code] || {
        clientCode: code,
        clientName: code,
        email: '',
        totalBudgetCents: 0,
        totalPortfolioCents: 0,
        updatedAt: new Date().toISOString()
      };
      const projects = Object.values(state.projects).filter(p => p.clientCode === code);
      const txs = Object.values(state.transactions).filter(t => t.clientCode === code);
      return computeClientLedgerSummary(client, projects, txs, {
        ...options,
        storageMode: options.storageMode || 'memory'
      });
    }
  };
}

function createFileLedgerStore(filePath) {
  let writeChain = Promise.resolve();

  function readFromDisk() {
    if (!fs.existsSync(filePath)) {
      return createMemoryLedgerStore();
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) {
      return createMemoryLedgerStore();
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('File ledger PRI corrotto: struttura JSON non valida');
    }
    return createMemoryLedgerStore(parsed);
  }

  function writeToDisk(mem) {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(mem.getStateSnapshot(), null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  }

  function enqueueWrite(fn) {
    const run = writeChain.then(fn, fn);
    writeChain = run.catch(() => {});
    return run;
  }

  return {
    mode: 'local_file',
    async upsertClient(clientCode, data) {
      return enqueueWrite(async () => {
        const mem = readFromDisk();
        const res = await mem.upsertClient(clientCode, data);
        writeToDisk(mem);
        return res;
      });
    },
    async upsertProject(clientCode, projectId, data) {
      return enqueueWrite(async () => {
        const mem = readFromDisk();
        const res = await mem.upsertProject(clientCode, projectId, data);
        writeToDisk(mem);
        return res;
      });
    },
    async applyStripeEvent(event) {
      return enqueueWrite(async () => {
        const mem = readFromDisk();
        const res = await mem.applyStripeEvent(event);
        if (res.ok && !res.duplicate) writeToDisk(mem);
        return res;
      });
    },
    async getClientSummary(clientCode, options = {}) {
      await writeChain;
      const mem = readFromDisk();
      return mem.getClientSummary(clientCode, { ...options, storageMode: 'local_file' });
    }
  };
}

function createSupabaseLedgerStore({ url, apiKey, fetchImpl = globalThis.fetch }) {
  const baseUrl = String(url || '').replace(/\/+$/, '');
  const headers = {
    apikey: apiKey,
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json'
  };

  async function sbFetch(relPath, opts = {}) {
    const res = await fetchImpl(`${baseUrl}/rest/v1/${relPath}`, {
      ...opts,
      signal: opts.signal || AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: Object.assign({}, headers, opts.headers || {})
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Supabase REST ${res.status}: ${txt.slice(0, 200)}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  async function findSupabaseTransaction(mutation) {
    const filters = [
      `tx_key=eq.${encodeURIComponent(mutation.txKey)}`
    ];
    if (mutation.paymentIntentId) filters.push(`payment_intent_id=eq.${encodeURIComponent(mutation.paymentIntentId)}`);
    if (mutation.checkoutSessionId) filters.push(`checkout_session_id=eq.${encodeURIComponent(mutation.checkoutSessionId)}`);
    if (mutation.invoiceId) filters.push(`invoice_id=eq.${encodeURIComponent(mutation.invoiceId)}`);
    if (mutation.chargeId) filters.push(`charge_id=eq.${encodeURIComponent(mutation.chargeId)}`);

    for (const q of filters) {
      const rows = await sbFetch(`pri_transactions?${q}&select=*`);
      if (Array.isArray(rows) && rows[0]) return rows[0];
    }
    return null;
  }

  return {
    mode: 'supabase',
    async upsertClient(clientCode, data = {}) {
      const code = cleanId(clientCode);
      const existingRows = await sbFetch(`pri_clients?client_code=eq.${encodeURIComponent(code)}&select=*`);
      const prev = Array.isArray(existingRows) && existingRows[0] ? existingRows[0] : null;
      const row = {
        client_code: code,
        client_name: cleanText(data.clientName) || (prev && prev.client_name) || code,
        email: cleanText(data.email) || (prev && prev.email) || null,
        total_budget_cents: Math.max(prev ? Number(prev.total_budget_cents || 0) : 0, toSafeNonNegInt(data.totalBudgetCents)),
        total_portfolio_cents: Math.max(prev ? Number(prev.total_portfolio_cents || 0) : 0, toSafeNonNegInt(data.totalPortfolioCents)),
        updated_at: new Date().toISOString()
      };
      await sbFetch('pri_clients?on_conflict=client_code', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(row)
      });
      return row;
    },
    async upsertProject(clientCode, projectId, data = {}) {
      const code = cleanId(clientCode);
      const pid = cleanId(projectId) || 'default';
      const existingRows = await sbFetch(`pri_projects?client_code=eq.${encodeURIComponent(code)}&project_id=eq.${encodeURIComponent(pid)}&select=*`);
      const prev = Array.isArray(existingRows) && existingRows[0] ? existingRows[0] : null;
      const phase = (data.phaseIndex || data.phaseLabel || data.phaseProgressPct !== undefined)
        ? normalizePhase(data.phaseIndex, data.phaseLabel, data.phaseProgressPct)
        : normalizePhase(prev && prev.phase_index, prev && prev.phase_label, prev && prev.phase_progress_pct);
      const row = {
        client_code: code,
        project_id: pid,
        project_name: (data.projectName && data.projectName !== 'Commessa Toscan Costruzioni')
          ? cleanText(data.projectName)
          : ((prev && prev.project_name) || cleanText(data.projectName) || 'Commessa Toscan Costruzioni'),
        phase_index: phase.phaseIndex,
        phase_label: phase.phaseLabel,
        phase_progress_pct: phase.phaseProgressPct,
        budget_cents: Math.max(prev ? Number(prev.budget_cents || 0) : 0, toSafeNonNegInt(data.budgetCents)),
        updated_at: new Date().toISOString()
      };
      await sbFetch('pri_projects?on_conflict=client_code,project_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(row)
      });
      return row;
    },
    async applyStripeEvent(event) {
      const mutation = parseStripeEventToMutation(event);
      if (mutation.kind === 'invalid') {
        return { ok: false, status: 400, error: mutation.reason };
      }

      const seen = await sbFetch(`pri_stripe_events?event_id=eq.${encodeURIComponent(mutation.eventId)}&select=event_id,client_code`);
      if (Array.isArray(seen) && seen.length > 0) {
        return {
          ok: true,
          duplicate: true,
          eventId: mutation.eventId,
          clientCode: seen[0].client_code || ''
        };
      }

      let resolvedClientCode = mutation.clientCode || '';
      let resolvedTxKey = mutation.txKey || '';

      if (mutation.kind === 'payment') {
        await this.upsertClient(mutation.clientCode, {
          clientName: mutation.clientName,
          email: mutation.customerEmail,
          totalBudgetCents: mutation.totalBudgetCents,
          totalPortfolioCents: mutation.totalPortfolioCents
        });

        const prevTx = await findSupabaseTransaction(mutation);
        const effectiveProjectId = (prevTx && prevTx.project_id && prevTx.project_id !== 'default' && !mutation.hasExplicitProject)
          ? prevTx.project_id
          : mutation.projectId;
        const effectiveProjectName = (prevTx && prevTx.project_name && prevTx.project_id !== 'default' && !mutation.hasExplicitProject)
          ? prevTx.project_name
          : mutation.projectName;

        const projOpts = {
          projectName: effectiveProjectName,
          budgetCents: mutation.projectBudgetCents
        };
        if (mutation.hasExplicitPhase) {
          projOpts.phaseIndex = mutation.phase.phaseIndex;
          projOpts.phaseLabel = mutation.phase.phaseLabel;
          projOpts.phaseProgressPct = mutation.phase.phaseProgressPct;
        }
        await this.upsertProject(mutation.clientCode, effectiveProjectId, projOpts);

        // Controllo rimborsi out-of-order (per refund_key, payment_intent_id o charge_id) SENZA cancellare prima del POST tx
        let pendingRefundCents = 0;
        const pendingRefundKeysToDelete = new Set();
        const pendQueries = [
          `refund_key=eq.${encodeURIComponent(mutation.txKey)}`
        ];
        if (mutation.paymentIntentId) {
          pendQueries.push(`refund_key=eq.${encodeURIComponent('pi:' + mutation.paymentIntentId)}`);
          pendQueries.push(`payment_intent_id=eq.${encodeURIComponent(mutation.paymentIntentId)}`);
        }
        if (mutation.chargeId) {
          pendQueries.push(`refund_key=eq.${encodeURIComponent('ch:' + mutation.chargeId)}`);
          pendQueries.push(`charge_id=eq.${encodeURIComponent(mutation.chargeId)}`);
        }
        for (const pq of pendQueries) {
          const pendRows = await sbFetch(`pri_pending_refunds?${pq}&select=*`);
          if (Array.isArray(pendRows)) {
            for (const pr of pendRows) {
              pendingRefundCents = Math.max(pendingRefundCents, toSafeNonNegInt(pr.refunded_cents));
              if (pr.refund_key) pendingRefundKeysToDelete.add(pr.refund_key);
            }
          }
        }

        const nextGross = Math.max(prevTx ? Number(prevTx.gross_cents || 0) : 0, mutation.grossCents);
        const nextRefunded = Math.max(prevTx ? Number(prevTx.refunded_cents || 0) : 0, pendingRefundCents);
        resolvedTxKey = prevTx ? prevTx.tx_key : mutation.txKey;

        const txRow = {
          tx_key: resolvedTxKey,
          client_code: mutation.clientCode,
          project_id: effectiveProjectId,
          project_name: effectiveProjectName,
          stripe_event_id: prevTx ? prevTx.stripe_event_id : mutation.eventId,
          payment_intent_id: mutation.paymentIntentId || (prevTx && prevTx.payment_intent_id) || null,
          charge_id: mutation.chargeId || (prevTx && prevTx.charge_id) || null,
          checkout_session_id: mutation.checkoutSessionId || (prevTx && prevTx.checkout_session_id) || null,
          invoice_id: mutation.invoiceId || (prevTx && prevTx.invoice_id) || null,
          event_type: prevTx ? prevTx.event_type : mutation.eventType,
          currency: mutation.currency,
          gross_cents: nextGross,
          refunded_cents: nextRefunded,
          status: computeTxStatus(nextGross, nextRefunded),
          customer_email: mutation.customerEmail || (prevTx && prevTx.customer_email) || null,
          occurred_at: (prevTx && prevTx.occurred_at) || mutation.occurredAt,
          updated_at: new Date().toISOString()
        };
        await sbFetch('pri_transactions?on_conflict=tx_key', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(txRow)
        });

        for (const delKey of pendingRefundKeysToDelete) {
          await sbFetch(`pri_pending_refunds?refund_key=eq.${encodeURIComponent(delKey)}`, {
            method: 'DELETE',
            headers: { Prefer: 'return=minimal' }
          });
        }
      }

      if (mutation.kind === 'refund') {
        const prevTx = await findSupabaseTransaction(mutation);
        if (prevTx) {
          resolvedClientCode = prevTx.client_code;
          resolvedTxKey = prevTx.tx_key;
          const nextRefunded = Math.max(Number(prevTx.refunded_cents || 0), mutation.refundedCents);
          await sbFetch(`pri_transactions?tx_key=eq.${encodeURIComponent(prevTx.tx_key)}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({
              refunded_cents: nextRefunded,
              charge_id: mutation.chargeId || prevTx.charge_id || null,
              payment_intent_id: mutation.paymentIntentId || prevTx.payment_intent_id || null,
              status: computeTxStatus(prevTx.gross_cents, nextRefunded),
              updated_at: new Date().toISOString()
            })
          });
          await sbFetch(`pri_clients?client_code=eq.${encodeURIComponent(resolvedClientCode)}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({ updated_at: new Date().toISOString() })
          });
        } else {
          const rKey = mutation.paymentIntentId
            ? `pi:${mutation.paymentIntentId}`
            : (mutation.chargeId ? `ch:${mutation.chargeId}` : mutation.txKey);
          const pendRows = await sbFetch(`pri_pending_refunds?refund_key=eq.${encodeURIComponent(rKey)}&select=*`);
          const prevPend = Array.isArray(pendRows) && pendRows[0] ? pendRows[0] : null;
          await sbFetch('pri_pending_refunds?on_conflict=refund_key', {
            method: 'POST',
            headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify({
              refund_key: rKey,
              payment_intent_id: mutation.paymentIntentId || null,
              charge_id: mutation.chargeId || null,
              refunded_cents: Math.max(prevPend ? Number(prevPend.refunded_cents || 0) : 0, mutation.refundedCents),
              occurred_at: mutation.occurredAt,
              updated_at: new Date().toISOString()
            })
          });
        }
      }

      await sbFetch('pri_stripe_events?on_conflict=event_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify({
          event_id: mutation.eventId,
          event_type: mutation.eventType,
          client_code: resolvedClientCode || null,
          processed_at: new Date().toISOString()
        })
      });

      return {
        ok: true,
        duplicate: false,
        ignored: mutation.kind === 'ignored',
        eventId: mutation.eventId,
        clientCode: resolvedClientCode,
        txKey: resolvedTxKey
      };
    },
    async getClientSummary(clientCode, options = {}) {
      const code = cleanId(clientCode);
      const [clients, projects, txs] = await Promise.all([
        sbFetch(`pri_clients?client_code=eq.${encodeURIComponent(code)}&select=*`),
        sbFetch(`pri_projects?client_code=eq.${encodeURIComponent(code)}&select=*`),
        sbFetch(`pri_transactions?client_code=eq.${encodeURIComponent(code)}&order=occurred_at.desc&select=*`)
      ]);

      const cRow = Array.isArray(clients) && clients[0] ? clients[0] : null;
      const clientRecord = cRow
        ? {
            clientCode: cRow.client_code,
            clientName: cRow.client_name,
            email: cRow.email || '',
            totalBudgetCents: Number(cRow.total_budget_cents || 0),
            totalPortfolioCents: Number(cRow.total_portfolio_cents || 0),
            updatedAt: cRow.updated_at
          }
        : { clientCode: code, clientName: code, totalBudgetCents: 0, totalPortfolioCents: 0 };

      const projectRecords = (projects || []).map(p => ({
        projectId: p.project_id,
        projectName: p.project_name,
        phaseIndex: p.phase_index,
        phaseLabel: p.phase_label,
        phaseProgressPct: p.phase_progress_pct,
        budgetCents: Number(p.budget_cents || 0)
      }));

      const txRecords = (txs || []).map(t => ({
        txKey: t.tx_key,
        clientCode: t.client_code,
        projectId: t.project_id,
        projectName: t.project_name,
        eventType: t.event_type,
        currency: t.currency,
        grossCents: Number(t.gross_cents || 0),
        refundedCents: Number(t.refunded_cents || 0),
        occurredAt: t.occurred_at
      }));

      return computeClientLedgerSummary(clientRecord, projectRecords, txRecords, {
        ...options,
        storageMode: 'supabase'
      });
    }
  };
}

function getDefaultLedgerStore(env = process.env) {
  const sbUrl = env.SUPABASE_URL && env.SUPABASE_URL.trim();
  const sbKey = (env.SUPABASE_SERVICE_KEY || env.SUPABASE_SECRET_KEY || env.SUPABASE_KEY || '').trim();
  if (sbUrl && sbKey) {
    return createSupabaseLedgerStore({ url: sbUrl, apiKey: sbKey });
  }
  if (env.VERCEL === '1' || env.VERCEL_ENV === 'production') {
    const err = new Error('SUPABASE_URL e SUPABASE_SERVICE_KEY obbligatorie in produzione serverless');
    err.statusCode = 503;
    throw err;
  }
  const ledgerFile = (env.PRI_LEDGER_FILE || '/tmp/toscan-pri-ledger.json').trim();
  return createFileLedgerStore(ledgerFile);
}

module.exports = {
  DEFAULT_PHASES,
  DEFAULT_TOLERANCE_SECONDS,
  cleanId,
  cleanText,
  verifyStripeSignature,
  signClientToken,
  verifyClientToken,
  parseStripeEventToMutation,
  computeClientLedgerSummary,
  createMemoryLedgerStore,
  createFileLedgerStore,
  createSupabaseLedgerStore,
  getDefaultLedgerStore
};
