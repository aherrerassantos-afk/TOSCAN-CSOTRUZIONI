'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  ROI_RANGE_LABEL,
  getVerifiedProjects,
  getVerifiedProjectById,
  resolveVerifiedProjectOrDefault,
  normalizeRoiPercent,
  addTwelveMonthsIso,
  computeBoxPayout,
  maskIban,
  computeProjectFundingStates
} = require('./pri-projects');

const DEFAULT_TOLERANCE_SECONDS = 300;
const MAX_CLIENT_CODE_LEN = 80;
const FETCH_TIMEOUT_MS = 8000;
const CASHOUT_LOCK_TTL_MS = 120 * 1000;

function toValidDate(val, fallbackNow = true) {
  if (val === undefined || val === null) {
    return fallbackNow ? new Date() : null;
  }
  const d = val instanceof Date ? val : new Date(val);
  if (Number.isNaN(d.getTime())) {
    throw new Error('Data non valida');
  }
  return d;
}
  function deriveBoxIdFromTxKey(txKey) {
  const digest = crypto.createHash('sha256').update(String(txKey || '')).digest('hex').slice(0, 12).toUpperCase();
  return `BOX-${digest}`;
}

function buildPaymentTrace(meta, { paymentIntentId, checkoutSessionId, invoiceId, chargeId, eventId, txKey }) {
  const explicitTrace = cleanText(
    (meta && (meta.payment_trace || meta.bank_reference || meta.cro || meta.movement_ref)) || '',
    120
  );
  return explicitTrace || paymentIntentId || checkoutSessionId || invoiceId || chargeId || eventId || txKey || '';
}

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

  if (eventType === 'checkout.session.completed' || eventType === 'checkout.session.async_payment_succeeded') {
    if (eventType === 'checkout.session.completed' && obj.payment_status !== 'paid') {
      return { kind: 'ignored', eventId, eventType, reason: 'Sessione checkout non pagata (payment_status !== paid)' };
    }
    const clientCode = cleanId(meta.client_code || meta.cliente_id || meta.investorId || obj.client_reference_id || '');
    if (!clientCode) {
      return { kind: 'ignored', eventId, eventType, reason: 'client_code mancante su checkout.session' };
    }
    const grossCents = toSafeNonNegInt(obj.amount_total);
    const paymentIntentId = extractStripeId(obj.payment_intent);
    const checkoutSessionId = extractStripeId(obj.id);
    const invoiceId = extractStripeId(obj.invoice);
    const chargeId = extractStripeId(obj.latest_charge || obj.charge || meta.charge_id || '');
    const customerId = extractStripeId(obj.customer);
    const txKey = paymentIntentId ? `pi:${paymentIntentId}` : (invoiceId ? `inv:${invoiceId}` : `cs:${checkoutSessionId || eventId}`);
    const rawProjectId = cleanId(meta.project_id || meta.progetto_id || meta.projectId || '');
    const rawProjectName = cleanText(meta.project_name || meta.progetto_nome || meta.projectName || '');
    const verifiedProj = resolveVerifiedProjectOrDefault(rawProjectId, rawProjectName);
    const hasExplicitProject = Boolean(rawProjectId);
    const projectId = rawProjectId || 'default';
    const projectName = rawProjectName || verifiedProj.name;
    const hasExplicitPhase = meta.phase_index !== undefined || meta.phase_label !== undefined || meta.phase_progress_pct !== undefined;
    const phase = normalizePhase(meta.phase_index, meta.phase_label, meta.phase_progress_pct);
    const hasExplicitRoi = meta.roi_annual_percent !== undefined || meta.roi_pct !== undefined;
    const roiAnnualPercent = normalizeRoiPercent(meta.roi_annual_percent || meta.roi_pct);
    const paymentTrace = buildPaymentTrace(meta, { paymentIntentId, checkoutSessionId, invoiceId, chargeId, eventId, txKey });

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
      hasExplicitRoi,
      roiAnnualPercent,
      paymentTrace,
      projectBudgetCents: toSafeNonNegInt(meta.project_budget_cents),
      totalBudgetCents: toSafeNonNegInt(meta.total_budget_cents),
      totalPortfolioCents: toSafeNonNegInt(meta.total_portfolio_cents),
      paymentIntentId,
      checkoutSessionId,
      invoiceId,
      chargeId,
      customerId,
      currency,
      grossCents,
      occurredAt
    };
  }

  if (eventType === 'payment_intent.succeeded') {
    const clientCode = cleanId(meta.client_code || meta.cliente_id || meta.investorId || '');
    if (!clientCode) {
      return { kind: 'ignored', eventId, eventType, reason: 'client_code mancante su payment_intent' };
    }
    const grossCents = toSafeNonNegInt(obj.amount_received !== undefined ? obj.amount_received : obj.amount);
    const paymentIntentId = extractStripeId(obj.id);
    const invoiceId = extractStripeId(obj.invoice);
    const chargeId = extractStripeId(obj.latest_charge);
    const txKey = paymentIntentId ? `pi:${paymentIntentId}` : `ev:${eventId}`;
    const rawProjectId = cleanId(meta.project_id || meta.progetto_id || meta.projectId || '');
    const rawProjectName = cleanText(meta.project_name || meta.progetto_nome || meta.projectName || '');
    const verifiedProj = resolveVerifiedProjectOrDefault(rawProjectId, rawProjectName);
    const hasExplicitProject = Boolean(rawProjectId);
    const projectId = rawProjectId || 'default';
    const projectName = rawProjectName || verifiedProj.name;
    const hasExplicitPhase = meta.phase_index !== undefined || meta.phase_label !== undefined || meta.phase_progress_pct !== undefined;
    const phase = normalizePhase(meta.phase_index, meta.phase_label, meta.phase_progress_pct);
    const hasExplicitRoi = meta.roi_annual_percent !== undefined || meta.roi_pct !== undefined;
    const roiAnnualPercent = normalizeRoiPercent(meta.roi_annual_percent || meta.roi_pct);
    const paymentTrace = buildPaymentTrace(meta, { paymentIntentId, checkoutSessionId: '', invoiceId, chargeId, eventId, txKey });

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
      hasExplicitRoi,
      roiAnnualPercent,
      paymentTrace,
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
    const clientCode = cleanId(mergedMeta.client_code || mergedMeta.cliente_id || mergedMeta.investorId || '');
    if (!clientCode) {
      return { kind: 'ignored', eventId, eventType, reason: 'client_code mancante su invoice.paid' };
    }
    const grossCents = toSafeNonNegInt(obj.amount_paid);
    const paymentIntentId = extractStripeId(obj.payment_intent);
    const invoiceId = extractStripeId(obj.id);
    const chargeId = extractStripeId(obj.charge);
    const txKey = paymentIntentId ? `pi:${paymentIntentId}` : `inv:${invoiceId || eventId}`;
    const verifiedProj = resolveVerifiedProjectOrDefault(mergedMeta.project_id || mergedMeta.progetto_id || '', mergedMeta.project_name || mergedMeta.progetto_nome || '');
    const hasExplicitProject = Boolean(cleanId(mergedMeta.project_id || mergedMeta.progetto_id || ''));
    const projectId = cleanId(mergedMeta.project_id || mergedMeta.progetto_id || '') || 'default';
    const projectName = cleanText(mergedMeta.project_name || mergedMeta.progetto_nome || '') || verifiedProj.name;
    const hasExplicitPhase = mergedMeta.phase_index !== undefined || mergedMeta.phase_label !== undefined || mergedMeta.phase_progress_pct !== undefined;
    const phase = normalizePhase(mergedMeta.phase_index, mergedMeta.phase_label, mergedMeta.phase_progress_pct);
    const hasExplicitRoi = mergedMeta.roi_annual_percent !== undefined || mergedMeta.roi_pct !== undefined;
    const roiAnnualPercent = normalizeRoiPercent(mergedMeta.roi_annual_percent || mergedMeta.roi_pct);
    const paymentTrace = buildPaymentTrace(mergedMeta, { paymentIntentId, checkoutSessionId: '', invoiceId, chargeId, eventId, txKey });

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
      hasExplicitRoi,
      roiAnnualPercent,
      paymentTrace,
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
    const clientCode = cleanId(meta.client_code || meta.cliente_id || meta.investorId || '');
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

function resolveEffectiveBoxStatus(storedStatus, reopenAtIso, nowMs) {
  if (storedStatus === 'CASHED_OUT_REQUESTED' || storedStatus === 'REINVESTED') {
    return storedStatus;
  }
  const reopenTs = Date.parse(reopenAtIso);
  if (Number.isFinite(reopenTs) && nowMs >= reopenTs) {
    return 'REOPENED';
  }
  return 'MATURING';
}

function normalizeBoxRecord(rawBox, nowDate = new Date()) {
  const nowMs = nowDate instanceof Date && !Number.isNaN(nowDate.getTime())
    ? nowDate.getTime()
    : Date.now();
  const project = resolveVerifiedProjectOrDefault(rawBox.projectId, rawBox.projectName);
  const closedAt = rawBox.closedAt || new Date(nowMs).toISOString();
  const reopenAt = rawBox.reopenAt || addTwelveMonthsIso(closedAt);
  const capitalCents = toSafeNonNegInt(rawBox.capitalCents);
  const roiAnnualPercent = normalizeRoiPercent(rawBox.roiAnnualPercent);
  const payout = computeBoxPayout(capitalCents, roiAnnualPercent);
  const status = resolveEffectiveBoxStatus(rawBox.status, reopenAt, nowMs);
  const reopenTs = Date.parse(reopenAt);
  const daysRemaining = Number.isFinite(reopenTs) && reopenTs > nowMs
    ? Math.ceil((reopenTs - nowMs) / 86400000)
    : 0;

  return {
    boxId: cleanId(rawBox.boxId),
    clientCode: cleanId(rawBox.clientCode),
    projectId: project.projectId,
    projectName: project.name,
    projectLocation: project.location,
    projectTypology: project.typology,
    sourcePdf: project.sourcePdf,
    capitalCents: payout.capitalCents,
    roiAnnualPercent: payout.roiAnnualPercent,
    roiLabel: ROI_RANGE_LABEL,
    interestCents: payout.interestCents,
    totalPayoutCents: payout.totalPayoutCents,
    minTotalPayoutCents: payout.minTotalPayoutCents,
    maxTotalPayoutCents: payout.maxTotalPayoutCents,
    paymentTrace: cleanText(rawBox.paymentTrace || rawBox.sourceTxKey || rawBox.boxId, 160),
    closedMovementLabel: cleanText(rawBox.closedMovementLabel || (`Versamento ${rawBox.paymentTrace || rawBox.sourceTxKey || rawBox.boxId}`), 200),
    sourceTxKey: cleanText(rawBox.sourceTxKey || '', 120),
    parentBoxId: cleanId(rawBox.parentBoxId || ''),
    closedAt,
    reopenAt,
    daysRemaining,
    status,
    canReinvest: status === 'REOPENED' && payout.capitalCents > 0,
    canCashout: status === 'REOPENED' && payout.capitalCents > 0,
    reinvestedAt: rawBox.reinvestedAt || null,
    reinvestedIntoBoxId: cleanId(rawBox.reinvestedIntoBoxId || '') || null,
    reinvestedProjectId: cleanId(rawBox.reinvestedProjectId || '') || null,
    cashoutRequestedAt: rawBox.cashoutRequestedAt || null,
    cashoutAccountHolder: cleanText(rawBox.cashoutAccountHolder || '', 120) || null,
    cashoutIbanMasked: cleanText(rawBox.cashoutIbanMasked || '', 40) || null,
    cashoutEmailId: cleanText(rawBox.cashoutEmailId || '', 120) || null
  };
}

function buildInvestmentBoxesFromLedger(clientCode, txRecords, storedBoxRecords, nowDate = new Date()) {
  const validNow = toValidDate(nowDate);
  const byTxKey = new Map();
  for (const tx of txRecords || []) {
    if (String(tx.currency || 'eur').toLowerCase() !== 'eur') continue;
    byTxKey.set(tx.txKey, tx);
  }

  const rawMap = new Map();
  const coveredTxKeys = new Set();
  for (const b of storedBoxRecords || []) {
    if (!b || cleanId(b.clientCode) !== clientCode) continue;
    const bid = cleanId(b.boxId);
    if (!bid) continue;
    rawMap.set(bid, Object.assign({}, b));
    if (b.sourceTxKey) coveredTxKeys.add(b.sourceTxKey);
  }

  // Propaga eventuale riduzione/rimborso da una tx sorgente lungo tutta la catena parentBoxId -> figlia
  function resolveChainCapital(box, seen = new Set()) {
    if (!box || seen.has(box.boxId)) return toSafeNonNegInt(box && box.capitalCents);
    seen.add(box.boxId);
    let cap = toSafeNonNegInt(box.capitalCents);
    if (box.sourceTxKey && byTxKey.has(box.sourceTxKey)) {
      const tx = byTxKey.get(box.sourceTxKey);
      const txNet = Math.max(0, toSafeNonNegInt(tx.grossCents) - toSafeNonNegInt(tx.refundedCents));
      cap = Math.min(cap, txNet);
      return cap;
    }
    if (box.parentBoxId && rawMap.has(box.parentBoxId)) {
      const parentCap = resolveChainCapital(rawMap.get(box.parentBoxId), seen);
      cap = Math.min(cap, parentCap);
    }
    return cap;
  }

  const boxesById = new Map();
  for (const [bid, b] of rawMap.entries()) {
    let effectiveCapital = toSafeNonNegInt(b.capitalCents);
    if (b.status !== 'CASHED_OUT_REQUESTED') {
      effectiveCapital = resolveChainCapital(b);
    }
    if (effectiveCapital <= 0 && b.status !== 'CASHED_OUT_REQUESTED' && b.status !== 'REINVESTED') {
      continue;
    }
    boxesById.set(bid, normalizeBoxRecord(Object.assign({}, b, { capitalCents: effectiveCapital }), validNow));
  }

  for (const tx of txRecords || []) {
    if (String(tx.currency || 'eur').toLowerCase() !== 'eur') continue;
    if (coveredTxKeys.has(tx.txKey)) continue;
    const netCents = Math.max(0, toSafeNonNegInt(tx.grossCents) - toSafeNonNegInt(tx.refundedCents));
    if (netCents <= 0) continue;
    const boxId = deriveBoxIdFromTxKey(tx.txKey);
    if (boxesById.has(boxId)) continue;
    const closedAt = tx.occurredAt || validNow.toISOString();
    const trace = tx.paymentTrace || tx.paymentIntentId || tx.checkoutSessionId || tx.invoiceId || tx.chargeId || tx.txKey;
    boxesById.set(boxId, normalizeBoxRecord({
      boxId,
      clientCode,
      projectId: tx.projectId,
      projectName: tx.projectName,
      capitalCents: netCents,
      roiAnnualPercent: tx.roiAnnualPercent,
      paymentTrace: trace,
      closedMovementLabel: `${tx.eventType || 'versamento'} (${trace})`,
      sourceTxKey: tx.txKey,
      status: 'MATURING',
      closedAt,
      reopenAt: addTwelveMonthsIso(closedAt)
    }, validNow));
  }

  const orderWeight = { REOPENED: 0, MATURING: 1, CASHED_OUT_REQUESTED: 2, REINVESTED: 3 };
  return Array.from(boxesById.values()).sort((a, b) => {
    const wa = orderWeight[a.status] ?? 9;
    const wb = orderWeight[b.status] ?? 9;
    if (wa !== wb) return wa - wb;
    return String(b.closedAt || '').localeCompare(String(a.closedAt || ''));
  });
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
          projectName: cleanText(tx.projectName) || 'Progetto non specificato',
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

  const nowDate = toValidDate(options.nowDate);
  const monthlyFlow = buildMonthlyFlow(normalizedTxs, nowDate);
  const investmentBoxes = buildInvestmentBoxesFromLedger(
    clientCode,
    txRecords,
    options.boxRecords || [],
    nowDate
  );
  const totalBoxCapitalCents = investmentBoxes
    .filter(b => b.status === 'MATURING' || b.status === 'REOPENED')
    .reduce((acc, b) => acc + toSafeNonNegInt(b.capitalCents), 0);

  const prof = options.investorProfile && typeof options.investorProfile === 'object'
    ? options.investorProfile
    : {};
  const contractRec = prof.contract && typeof prof.contract === 'object' && prof.contract.acceptedAt
    ? {
        accepted: true,
        contractVersion: cleanText(prof.contract.contractVersion || '', 40),
        acceptedAt: prof.contract.acceptedAt,
        contractHash: cleanText(prof.contract.contractHash || '', 128),
        acceptedByName: cleanText(prof.contract.acceptedByName || '', 120),
        acceptedByEmail: cleanText(prof.contract.acceptedByEmail || '', 160)
      }
    : {
        accepted: false,
        contractVersion: null,
        acceptedAt: null,
        contractHash: null,
        acceptedByName: null,
        acceptedByEmail: null
      };

  const verifiedProjects = Array.isArray(options.projectFundingStates) && options.projectFundingStates.length > 0
    ? options.projectFundingStates
    : computeProjectFundingStates(investmentBoxes, options.projectConfigs || {});

  return {
    authenticated: true,
    clientCode,
    clientName: cleanText(clientRecord.clientName) || clientCode,
    isAdmin: Boolean(options.isAdmin),
    currency: 'eur',
    paidCents,
    totalBoxCapitalCents,
    remainingCents,
    totalBudgetCents,
    totalPortfolioCents,
    unallocatedCents,
    unallocatedSharePct,
    allocations,
    milestones,
    monthlyFlow,
    transactions: normalizedTxs,
    verifiedProjects,
    investmentBoxes,
    investorProfile: {
      clientCode,
      email: cleanText(clientRecord.email || contractRec.acceptedByEmail || '', 160) || '',
      hasStripeCustomer: Boolean(prof.stripeCustomerId),
      defaultPaymentMethod: prof.defaultPaymentMethod || null,
      contract: contractRec
    },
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
        boxes: Object.assign({}, initialData.boxes || {}),
        processedEvents: Object.assign({}, initialData.processedEvents || {}),
        pendingRefunds: Object.assign({}, initialData.pendingRefunds || {}),
        investorProfiles: Object.assign({}, initialData.investorProfiles || {}),
        projectConfigs: Object.assign({}, initialData.projectConfigs || {}),
        confirmationEmailsSent: Object.assign({}, initialData.confirmationEmailsSent || {})
      }
    : {
        clients: {},
        projects: {},
        transactions: {},
        boxes: {},
        processedEvents: {},
        pendingRefunds: {},
        investorProfiles: {},
        projectConfigs: {},
        confirmationEmailsSent: {}
      };

  function collectAllEffectiveBoxes(nowDate = new Date()) {
    const clientCodes = new Set();
    for (const c of Object.keys(state.clients)) clientCodes.add(cleanId(c));
    for (const t of Object.values(state.transactions)) {
      if (t && t.clientCode) clientCodes.add(cleanId(t.clientCode));
    }
    for (const b of Object.values(state.boxes)) {
      if (b && b.clientCode) clientCodes.add(cleanId(b.clientCode));
    }
    const allBoxes = [];
    for (const code of clientCodes) {
      if (!code) continue;
      const txs = Object.values(state.transactions).filter(t => t.clientCode === code);
      const boxes = Object.values(state.boxes).filter(b => b.clientCode === code);
      for (const norm of buildInvestmentBoxesFromLedger(code, txs, boxes, nowDate)) {
        allBoxes.push(norm);
      }
    }
    return allBoxes;
  }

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
      projectName: cleanText(patch.projectName) || 'Progetto non specificato',
      budgetCents: 0,
      ...DEFAULT_PHASES[1]
    };
    const nextPhase = patch.phase
      ? normalizePhase(patch.phase.phaseIndex, patch.phase.phaseLabel, patch.phase.phaseProgressPct)
      : { phaseIndex: prev.phaseIndex, phaseLabel: prev.phaseLabel, phaseProgressPct: prev.phaseProgressPct };

    const next = {
      clientCode: code,
      projectId: pid,
      projectName: (patch.projectName && patch.projectName !== 'Progetto non specificato')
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
            roiAnnualPercent: mutation.roiAnnualPercent,
            paymentTrace: mutation.paymentTrace,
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
          if (mutation.paymentTrace && !prevTx.paymentTrace) prevTx.paymentTrace = mutation.paymentTrace;
          if (mutation.hasExplicitRoi) prevTx.roiAnnualPercent = mutation.roiAnnualPercent;
        }

        const activeTx = prevTx || state.transactions[mutation.txKey];
        if (activeTx && String(activeTx.currency || 'eur').toLowerCase() === 'eur') {
          const netCents = Math.max(0, toSafeNonNegInt(activeTx.grossCents) - toSafeNonNegInt(activeTx.refundedCents));
          const derivedBoxId = deriveBoxIdFromTxKey(activeTx.txKey);
          const prevBox = state.boxes[derivedBoxId];
          const boxProj = resolveVerifiedProjectOrDefault(activeTx.projectId, activeTx.projectName);
          if (!prevBox && netCents > 0) {
            const closedAt = activeTx.occurredAt || new Date().toISOString();
            const trace = activeTx.paymentTrace || activeTx.paymentIntentId || activeTx.checkoutSessionId || activeTx.invoiceId || activeTx.chargeId || activeTx.txKey;
            state.boxes[derivedBoxId] = {
              boxId: derivedBoxId,
              clientCode: activeTx.clientCode,
              projectId: boxProj.projectId,
              capitalCents: netCents,
              roiAnnualPercent: normalizeRoiPercent(activeTx.roiAnnualPercent),
              paymentTrace: trace,
              closedMovementLabel: `${activeTx.eventType || 'versamento'} (${trace})`,
              sourceTxKey: activeTx.txKey,
              parentBoxId: '',
              status: 'MATURING',
              closedAt,
              reopenAt: addTwelveMonthsIso(closedAt)
            };
          } else if (prevBox && (prevBox.status === 'MATURING' || prevBox.status === 'REOPENED')) {
            prevBox.capitalCents = netCents;
            if (mutation.hasExplicitProject) {
              prevBox.projectId = boxProj.projectId;
            }
            if (mutation.hasExplicitRoi) {
              prevBox.roiAnnualPercent = normalizeRoiPercent(activeTx.roiAnnualPercent);
            }
          }
        }

        if (mutation.customerId) {
          const prevProf = state.investorProfiles[mutation.clientCode] || {};
          if (!prevProf.stripeCustomerId) {
            state.investorProfiles[mutation.clientCode] = Object.assign({}, prevProf, {
              stripeCustomerId: mutation.customerId,
              updatedAt: new Date().toISOString()
            });
          }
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
          const derivedBoxId = deriveBoxIdFromTxKey(targetTx.txKey);
          const netAfterRefund = Math.max(0, toSafeNonNegInt(targetTx.grossCents) - toSafeNonNegInt(targetTx.refundedCents));
          const queue = [derivedBoxId];
          for (const candidate of Object.values(state.boxes)) {
            if (candidate.boxId === derivedBoxId || (candidate.sourceTxKey && candidate.sourceTxKey === targetTx.txKey)) {
              if (candidate.status === 'MATURING' || candidate.status === 'REOPENED') {
                candidate.capitalCents = Math.min(toSafeNonNegInt(candidate.capitalCents), netAfterRefund);
              }
              queue.push(candidate.boxId);
            }
          }
          // Propaga anche alle box figlie (se la box sorgente era gia stata reinvestita)
          const visited = new Set();
          while (queue.length > 0) {
            const parentId = queue.shift();
            if (!parentId || visited.has(parentId)) continue;
            visited.add(parentId);
            for (const candidate of Object.values(state.boxes)) {
              if (candidate.parentBoxId === parentId) {
                if (candidate.status === 'MATURING' || candidate.status === 'REOPENED') {
                  candidate.capitalCents = Math.min(toSafeNonNegInt(candidate.capitalCents), netAfterRefund);
                }
                queue.push(candidate.boxId);
              }
            }
          }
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
      const boxRecords = Object.values(state.boxes).filter(b => b.clientCode === code);
      const nowDate = toValidDate(options.nowDate);
      const projectFundingStates = computeProjectFundingStates(
        collectAllEffectiveBoxes(nowDate),
        state.projectConfigs
      );
      return computeClientLedgerSummary(client, projects, txs, {
        ...options,
        boxRecords,
        investorProfile: state.investorProfiles[code] || null,
        projectFundingStates,
        projectConfigs: state.projectConfigs,
        storageMode: options.storageMode || 'memory'
      });
    },
    async getInvestorProfile(clientCode) {
      const code = cleanId(clientCode);
      const prof = state.investorProfiles[code] || {};
      const cli = state.clients[code] || {};
      return {
        clientCode: code,
        clientName: cleanText(cli.clientName || (prof.contract && prof.contract.acceptedByName) || code, 120),
        email: cleanText(cli.email || (prof.contract && prof.contract.acceptedByEmail) || '', 160),
        stripeCustomerId: cleanId(prof.stripeCustomerId || ''),
        defaultPaymentMethod: prof.defaultPaymentMethod ? Object.assign({}, prof.defaultPaymentMethod) : null,
        contract: prof.contract ? Object.assign({}, prof.contract) : null
      };
    },
    async acceptInvestorContract(clientCode, contractData = {}) {
      const code = cleanId(clientCode);
      if (!code) throw new Error('clientCode obbligatorio');
      const prev = state.investorProfiles[code] || {};
      if (prev.contract && prev.contract.acceptedAt) {
        const err = new Error('Contratto di Investimento già sottoscritto per questo investitore.');
        err.statusCode = 409;
        err.code = 'CONTRACT_ALREADY_ACCEPTED';
        throw err;
      }
      ensureClient(code, {
        clientName: contractData.acceptedByName
      });
      const nextContract = {
        clientCode: code,
        contractVersion: cleanText(contractData.contractVersion || '', 40),
        acceptedAt: contractData.acceptedAt || new Date().toISOString(),
        acceptedIp: cleanText(contractData.acceptedIp || 'unknown', 80),
        contractHash: cleanText(contractData.contractHash || '', 128),
        acceptedByName: cleanText(contractData.acceptedByName || '', 120),
        acceptedByEmail: cleanText(contractData.acceptedByEmail || '', 160).toLowerCase()
      };
      state.investorProfiles[code] = Object.assign({}, prev, {
        contract: nextContract,
        updatedAt: new Date().toISOString()
      });
      return Object.assign({}, nextContract);
    },
    async updateInvestorStripe(clientCode, { stripeCustomerId, defaultPaymentMethod } = {}) {
      const code = cleanId(clientCode);
      if (!code) throw new Error('clientCode obbligatorio');
      ensureClient(code);
      const prev = state.investorProfiles[code] || {};
      const next = Object.assign({}, prev, {
        updatedAt: new Date().toISOString()
      });
      if (typeof stripeCustomerId === 'string' && stripeCustomerId.trim()) {
        next.stripeCustomerId = cleanId(stripeCustomerId);
      }
      if (defaultPaymentMethod !== undefined) {
        next.defaultPaymentMethod = defaultPaymentMethod
          ? {
              id: cleanId(defaultPaymentMethod.id || ''),
              type: cleanText(defaultPaymentMethod.type || '', 40),
              brand: cleanText(defaultPaymentMethod.brand || '', 40),
              last4: cleanText(defaultPaymentMethod.last4 || '', 12),
              expMonth: Number.isFinite(Number(defaultPaymentMethod.expMonth)) ? Number(defaultPaymentMethod.expMonth) : null,
              expYear: Number.isFinite(Number(defaultPaymentMethod.expYear)) ? Number(defaultPaymentMethod.expYear) : null
            }
          : null;
      }
      state.investorProfiles[code] = next;
      return {
        clientCode: code,
        stripeCustomerId: next.stripeCustomerId || '',
        defaultPaymentMethod: next.defaultPaymentMethod || null
      };
    },
    async getProjectFundingStates(nowDate = new Date()) {
      return computeProjectFundingStates(collectAllEffectiveBoxes(toValidDate(nowDate)), state.projectConfigs);
    },
    async updateProjectFundingConfig(projectId, { fundingCapEur, manualSoldOut } = {}) {
      const proj = getVerifiedProjectById(projectId);
      if (!proj) {
        return { ok: false, status: 400, code: 'INVALID_PROJECT_ID', error: 'Progetto non valido' };
      }
      const prev = state.projectConfigs[proj.projectId] || { fundingCapEur: null, manualSoldOut: false };
      let nextCap = prev.fundingCapEur ?? null;
      if (fundingCapEur !== undefined) {
        if (fundingCapEur === null || fundingCapEur === '') {
          nextCap = null;
        } else {
          const num = Number(fundingCapEur);
          if (!Number.isFinite(num) || num <= 0) {
            return { ok: false, status: 400, code: 'INVALID_FUNDING_CAP', error: 'Tetto raccolta non valido (lascia vuoto per illimitato)' };
          }
          nextCap = Math.round(num * 100) / 100;
        }
      }
      const nextManualSoldOut = manualSoldOut !== undefined ? Boolean(manualSoldOut) : Boolean(prev.manualSoldOut);
      state.projectConfigs[proj.projectId] = {
        fundingCapEur: nextCap,
        manualSoldOut: nextManualSoldOut,
        updatedAt: new Date().toISOString()
      };
      const allStates = computeProjectFundingStates(collectAllEffectiveBoxes(new Date()), state.projectConfigs);
      return {
        ok: true,
        project: allStates.find(p => p.projectId === proj.projectId),
        projects: allStates
      };
    },
    async upsertBox(clientCode, data = {}) {
      const code = cleanId(clientCode);
      ensureClient(code);
      const boxId = cleanId(data.boxId) || `BOX-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
      const existingBox = state.boxes[boxId];
      if (existingBox && cleanId(existingBox.clientCode) !== code) {
        const err = new Error(`Box ${boxId} già associata ad un altro cliente`);
        err.statusCode = 409;
        throw err;
      }
      const proj = resolveVerifiedProjectOrDefault(data.projectId, data.projectName);
      const closedAt = data.closedAt || new Date().toISOString();
      const reopenAt = data.reopenAt || addTwelveMonthsIso(closedAt);
      const trace = cleanText(data.paymentTrace || boxId, 160);
      const row = {
        boxId,
        clientCode: code,
        projectId: proj.projectId,
        capitalCents: toSafeNonNegInt(data.capitalCents),
        roiAnnualPercent: normalizeRoiPercent(data.roiAnnualPercent),
        paymentTrace: trace,
        closedMovementLabel: cleanText(data.closedMovementLabel || `Bonifico ${trace}`, 200),
        sourceTxKey: cleanText(data.sourceTxKey || '', 120),
        parentBoxId: cleanId(data.parentBoxId || ''),
        status: ['MATURING', 'REOPENED', 'CASHED_OUT_REQUESTED', 'REINVESTED'].includes(data.status)
          ? data.status
          : 'MATURING',
        closedAt,
        reopenAt,
        reinvestedAt: data.reinvestedAt || null,
        reinvestedIntoBoxId: cleanId(data.reinvestedIntoBoxId || '') || null,
        reinvestedProjectId: cleanId(data.reinvestedProjectId || '') || null,
        cashoutRequestedAt: data.cashoutRequestedAt || null,
        cashoutAccountHolder: cleanText(data.cashoutAccountHolder || '', 120) || null,
        cashoutIbanMasked: cleanText(data.cashoutIbanMasked || '', 40) || null,
        cashoutEmailId: cleanText(data.cashoutEmailId || '', 120) || null,
        cashoutLockToken: cleanText(data.cashoutLockToken || '', 120) || null,
        cashoutLockedAt: data.cashoutLockedAt || null
      };
      state.boxes[boxId] = row;
      return normalizeBoxRecord(row, data.nowDate || new Date());
    },
    async getClientBox(clientCode, boxId, nowDate = new Date()) {
      const code = cleanId(clientCode);
      const bid = cleanId(boxId);
      if (!code || !bid) return null;
      const summary = await this.getClientSummary(code, { nowDate });
      return summary.investmentBoxes.find(b => b.boxId === bid) || null;
    },
    async claimConfirmationEmail(keys = [], nowIso = new Date().toISOString()) {
      const normalized = (Array.isArray(keys) ? keys : [keys])
        .map(k => cleanId(k))
        .filter(Boolean);
      if (normalized.length === 0) return { claimed: false };
      for (const k of normalized) {
        if (state.confirmationEmailsSent[k]) {
          return { claimed: false, alreadySentAt: state.confirmationEmailsSent[k] };
        }
      }
      for (const k of normalized) {
        state.confirmationEmailsSent[k] = nowIso;
      }
      return { claimed: true };
    },
    async releaseConfirmationEmail(keys = []) {
      const normalized = (Array.isArray(keys) ? keys : [keys])
        .map(k => cleanId(k))
        .filter(Boolean);
      let released = false;
      for (const k of normalized) {
        if (state.confirmationEmailsSent[k]) {
          delete state.confirmationEmailsSent[k];
          released = true;
        }
      }
      return { released };
    },
    async reinvestBox({ clientCode, boxId, targetProjectId, nowDate = new Date() }) {
      const code = cleanId(clientCode);
      const bid = cleanId(boxId);
      const targetProj = getVerifiedProjectById(targetProjectId);
      if (!targetProj) {
        return { ok: false, status: 400, code: 'INVALID_PROJECT_ID', error: 'Progetto selezionato non valido' };
      }
      const validNow = toValidDate(nowDate);
      const fundingStates = computeProjectFundingStates(collectAllEffectiveBoxes(validNow), state.projectConfigs);
      const targetState = fundingStates.find(p => p.projectId === targetProj.projectId);
      if (targetState && targetState.isSoldOut) {
        return { ok: false, status: 409, code: 'PROJECT_SOLD_OUT', error: `Il progetto ${targetProj.name} risulta SOLD OUT al momento.` };
      }
      const current = await this.getClientBox(code, bid, validNow);
      if (!current) {
        return { ok: false, status: 404, code: 'BOX_NOT_FOUND', error: 'Box Investimento non trovata' };
      }
      if (current.status === 'CASHED_OUT_REQUESTED') {
        return { ok: false, status: 409, code: 'BOX_ALREADY_CASHED_OUT', error: 'Incasso già richiesto per questa Box' };
      }
      if (current.status === 'REINVESTED') {
        return { ok: false, status: 409, code: 'BOX_ALREADY_REINVESTED', error: 'Questa Box è già stata reinvestita' };
      }
      if (current.status !== 'REOPENED') {
        return { ok: false, status: 409, code: 'BOX_NOT_REOPENED_YET', error: 'La Box non è ancora giunta a riapertura (+12 mesi)' };
      }
      if (current.capitalCents <= 0) {
        return { ok: false, status: 409, code: 'BOX_ZERO_CAPITAL', error: 'Capitale della Box non disponibile' };
      }
      if (
        targetProj.projectId !== current.projectId &&
        targetState &&
        targetState.fundingCapEur !== null &&
        targetState.fundingCapEur > 0
      ) {
        const capCents = Math.round(targetState.fundingCapEur * 100);
        if ((Number(targetState.raisedCents || 0) + Number(current.capitalCents || 0)) > capCents) {
          return {
            ok: false,
            status: 409,
            code: 'PROJECT_CAP_EXCEEDED',
            error: `Il capitale della Box supera la capienza residua su ${targetProj.name}.`
          };
        }
      }
      const storedLock = state.boxes[bid];
      if (storedLock && storedLock.cashoutLockToken) {
        const lockedAtMs = Date.parse(storedLock.cashoutLockedAt || '');
        if (Number.isFinite(lockedAtMs) && (validNow.getTime() - lockedAtMs) < CASHOUT_LOCK_TTL_MS) {
          return { ok: false, status: 409, code: 'BOX_CASHOUT_IN_PROGRESS', error: 'Richiesta di incasso già in corso per questa Box' };
        }
        delete storedLock.cashoutLockToken;
        delete storedLock.cashoutLockedAt;
      }

      const nowIso = validNow.toISOString();
      const newBoxId = `BOX-R-${crypto.randomUUID().slice(0, 10).toUpperCase()}`;

      const prevStored = state.boxes[bid] || {
        boxId: bid,
        clientCode: code,
        projectId: current.projectId,
        capitalCents: current.capitalCents,
        roiAnnualPercent: current.roiAnnualPercent,
        paymentTrace: current.paymentTrace,
        closedMovementLabel: current.closedMovementLabel,
        sourceTxKey: current.sourceTxKey,
        parentBoxId: current.parentBoxId,
        closedAt: current.closedAt,
        reopenAt: current.reopenAt
      };
      prevStored.status = 'REINVESTED';
      prevStored.reinvestedAt = nowIso;
      prevStored.reinvestedIntoBoxId = newBoxId;
      prevStored.reinvestedProjectId = targetProj.projectId;
      state.boxes[bid] = prevStored;

      const newStored = {
        boxId: newBoxId,
        clientCode: code,
        projectId: targetProj.projectId,
        capitalCents: current.capitalCents,
        roiAnnualPercent: normalizeRoiPercent(current.roiAnnualPercent),
        paymentTrace: current.paymentTrace,
        closedMovementLabel: `Reinvestimento da ${bid} (${current.paymentTrace})`,
        sourceTxKey: '',
        parentBoxId: bid,
        status: 'MATURING',
        closedAt: nowIso,
        reopenAt: addTwelveMonthsIso(nowIso)
      };
      state.boxes[newBoxId] = newStored;

      return {
        ok: true,
        sourceBoxId: bid,
        newBox: normalizeBoxRecord(newStored, validNow)
      };
    },
    async claimBoxForCashout({ clientCode, boxId, nowDate = new Date(), claimToken = '' }) {
      const code = cleanId(clientCode);
      const bid = cleanId(boxId);
      const validNow = toValidDate(nowDate);
      const current = await this.getClientBox(code, bid, validNow);
      if (!current) {
        return { ok: false, status: 404, code: 'BOX_NOT_FOUND', error: 'Box Investimento non trovata' };
      }
      if (current.status === 'CASHED_OUT_REQUESTED') {
        return { ok: false, status: 409, code: 'BOX_ALREADY_CASHED_OUT', error: 'Incasso già richiesto per questa Box' };
      }
      if (current.status === 'REINVESTED') {
        return { ok: false, status: 409, code: 'BOX_ALREADY_REINVESTED', error: 'Questa Box è già stata reinvestita' };
      }
      if (current.status !== 'REOPENED') {
        return { ok: false, status: 409, code: 'BOX_NOT_REOPENED_YET', error: 'La Box non è ancora giunta a riapertura (+12 mesi)' };
      }
      if (current.capitalCents <= 0) {
        return { ok: false, status: 409, code: 'BOX_ZERO_CAPITAL', error: 'Capitale della Box non disponibile' };
      }

      const token = cleanText(claimToken || '', 120) || crypto.randomUUID();
      const stored = state.boxes[bid] || {
        boxId: bid,
        clientCode: code,
        projectId: current.projectId,
        capitalCents: current.capitalCents,
        roiAnnualPercent: current.roiAnnualPercent,
        paymentTrace: current.paymentTrace,
        closedMovementLabel: current.closedMovementLabel,
        sourceTxKey: current.sourceTxKey,
        parentBoxId: current.parentBoxId,
        status: current.status,
        closedAt: current.closedAt,
        reopenAt: current.reopenAt
      };
      if (stored.cashoutLockToken && stored.cashoutLockToken !== token) {
        const lockedAtMs = Date.parse(stored.cashoutLockedAt || '');
        if (Number.isFinite(lockedAtMs) && (validNow.getTime() - lockedAtMs) < CASHOUT_LOCK_TTL_MS) {
          return { ok: false, status: 409, code: 'BOX_CASHOUT_IN_PROGRESS', error: 'Richiesta di incasso già in corso per questa Box' };
        }
      }
      stored.cashoutLockToken = token;
      stored.cashoutLockedAt = validNow.toISOString();
      state.boxes[bid] = stored;

      return {
        ok: true,
        claimToken: token,
        box: normalizeBoxRecord(stored, validNow)
      };
    },
    async releaseBoxCashoutClaim({ clientCode, boxId, claimToken = '' }) {
      const code = cleanId(clientCode);
      const bid = cleanId(boxId);
      const stored = state.boxes[bid];
      if (!stored || cleanId(stored.clientCode) !== code) {
        return { ok: true, released: false };
      }
      if (claimToken && stored.cashoutLockToken && stored.cashoutLockToken !== claimToken) {
        return { ok: false, released: false };
      }
      delete stored.cashoutLockToken;
      delete stored.cashoutLockedAt;
      return { ok: true, released: true };
    },
    async markBoxCashedOutRequested({ clientCode, boxId, accountHolder, ibanMasked, cashoutEmailId, nowDate = new Date(), claimToken = '', expectedCapitalCents }) {
      const code = cleanId(clientCode);
      const bid = cleanId(boxId);
      const validNow = toValidDate(nowDate);
      const current = await this.getClientBox(code, bid, validNow);
      if (!current) {
        return { ok: false, status: 404, code: 'BOX_NOT_FOUND', error: 'Box Investimento non trovata' };
      }
      if (current.status === 'CASHED_OUT_REQUESTED') {
        return { ok: false, status: 409, code: 'BOX_ALREADY_CASHED_OUT', error: 'Incasso già richiesto per questa Box' };
      }
      if (current.status === 'REINVESTED') {
        return { ok: false, status: 409, code: 'BOX_ALREADY_REINVESTED', error: 'Questa Box è già stata reinvestita' };
      }
      if (current.status !== 'REOPENED') {
        return { ok: false, status: 409, code: 'BOX_NOT_REOPENED_YET', error: 'La Box non è ancora giunta a riapertura (+12 mesi)' };
      }
      if (expectedCapitalCents !== undefined && expectedCapitalCents !== null && Number(current.capitalCents) !== Number(expectedCapitalCents)) {
        return { ok: false, status: 409, code: 'BOX_CAPITAL_CHANGED', error: 'Il capitale della Box è stato modificato durante l’operazione' };
      }

      const stored = state.boxes[bid] || {
        boxId: bid,
        clientCode: code,
        projectId: current.projectId,
        capitalCents: current.capitalCents,
        roiAnnualPercent: current.roiAnnualPercent,
        paymentTrace: current.paymentTrace,
        closedMovementLabel: current.closedMovementLabel,
        sourceTxKey: current.sourceTxKey,
        parentBoxId: current.parentBoxId,
        closedAt: current.closedAt,
        reopenAt: current.reopenAt
      };
      if (claimToken && stored.cashoutLockToken && stored.cashoutLockToken !== claimToken) {
        return { ok: false, status: 409, code: 'BOX_CASHOUT_IN_PROGRESS', error: 'Lock di incasso non corrispondente' };
      }
      const nowIso = validNow.toISOString();
      stored.status = 'CASHED_OUT_REQUESTED';
      stored.cashoutRequestedAt = nowIso;
      stored.cashoutAccountHolder = cleanText(accountHolder || '', 120);
      stored.cashoutIbanMasked = cleanText(ibanMasked || '', 40);
      stored.cashoutEmailId = cleanText(cashoutEmailId || '', 120);
      delete stored.cashoutLockToken;
      delete stored.cashoutLockedAt;
      state.boxes[bid] = stored;

      return {
        ok: true,
        box: normalizeBoxRecord(stored, validNow)
      };
    }
  };
}

function createWrappedLedgerStore({ mode, readState, writeState, maxRetries = 5 }) {
  let writeChain = Promise.resolve();

  function enqueueWrite(fn) {
    const run = writeChain.then(fn, fn);
    writeChain = run.catch(() => {});
    return run;
  }

  async function runWithRetry(mutator) {
    let lastErr = null;
    const attempts = Math.max(1, Number(maxRetries) || 1);
    for (let i = 0; i < attempts; i += 1) {
      const loaded = await readState();
      const mem = loaded.mem;
      const outcome = await mutator(mem);
      if (outcome && outcome.shouldWrite === false) {
        return outcome.result;
      }
      const writeRes = await writeState(mem, loaded.meta);
      if (writeRes && writeRes.retry) {
        lastErr = new Error('Conflitto concorrente in scrittura ledger, riprova');
        lastErr.statusCode = 409;
        const backoffMs = Math.min(400, 30 * (2 ** i) + Math.floor(Math.random() * 25));
        await new Promise(resolve => setTimeout(resolve, backoffMs));
        continue;
      }
      return outcome ? outcome.result : undefined;
    }
    throw lastErr || new Error('Impossibile persistere lo stato ledger dopo tentativi multipli');
  }

  return {
    mode,
    async upsertClient(clientCode, data) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.upsertClient(clientCode, data);
        return { shouldWrite: true, result };
      }));
    },
    async upsertProject(clientCode, projectId, data) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.upsertProject(clientCode, projectId, data);
        return { shouldWrite: true, result };
      }));
    },
    async applyStripeEvent(event) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.applyStripeEvent(event);
        return { shouldWrite: Boolean(result && result.ok && !result.duplicate), result };
      }));
    },
    async getClientSummary(clientCode, options = {}) {
      await writeChain;
      const { mem } = await readState();
      return mem.getClientSummary(clientCode, { ...options, storageMode: mode });
    },
    async upsertBox(clientCode, data = {}) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.upsertBox(clientCode, data);
        return { shouldWrite: true, result };
      }));
    },
    async getClientBox(clientCode, boxId, nowDate = new Date()) {
      await writeChain;
      const { mem } = await readState();
      return mem.getClientBox(clientCode, boxId, nowDate);
    },
    async reinvestBox(params) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.reinvestBox(params);
        return { shouldWrite: Boolean(result && result.ok), result };
      }));
    },
    async claimBoxForCashout(params) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.claimBoxForCashout(params);
        return { shouldWrite: Boolean(result && result.ok), result };
      }));
    },
    async releaseBoxCashoutClaim(params) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.releaseBoxCashoutClaim(params);
        return { shouldWrite: Boolean(result && result.released), result };
      }));
    },
    async markBoxCashedOutRequested(params) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.markBoxCashedOutRequested(params);
        return { shouldWrite: Boolean(result && result.ok), result };
      }));
    },
    async getInvestorProfile(clientCode) {
      await writeChain;
      const { mem } = await readState();
      return mem.getInvestorProfile(clientCode);
    },
    async acceptInvestorContract(clientCode, contractData) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.acceptInvestorContract(clientCode, contractData);
        return { shouldWrite: true, result };
      }));
    },
    async updateInvestorStripe(clientCode, patch) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.updateInvestorStripe(clientCode, patch);
        return { shouldWrite: true, result };
      }));
    },
    async getProjectFundingStates(nowDate = new Date()) {
      await writeChain;
      const { mem } = await readState();
      return mem.getProjectFundingStates(nowDate);
    },
    async updateProjectFundingConfig(projectId, patch) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.updateProjectFundingConfig(projectId, patch);
        return { shouldWrite: Boolean(result && result.ok), result };
      }));
    },
    async claimConfirmationEmail(keys, nowIso) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.claimConfirmationEmail(keys, nowIso);
        return { shouldWrite: Boolean(result && result.claimed), result };
      }));
    },
    async releaseConfirmationEmail(keys) {
      return enqueueWrite(() => runWithRetry(async (mem) => {
        const result = await mem.releaseConfirmationEmail(keys);
        return { shouldWrite: Boolean(result && result.released), result };
      }));
    }
  };
}

function createFileLedgerStore(filePath) {
  return createWrappedLedgerStore({
    mode: 'local_file',
    maxRetries: 1,
    async readState() {
      if (!fs.existsSync(filePath)) {
        return { mem: createMemoryLedgerStore(), meta: null };
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      if (!raw.trim()) {
        return { mem: createMemoryLedgerStore(), meta: null };
      }
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('File ledger PRI corrotto: struttura JSON non valida');
      }
      return { mem: createMemoryLedgerStore(parsed), meta: null };
    },
    async writeState(mem) {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(mem.getStateSnapshot(), null, 2), 'utf8');
        fs.renameSync(tmp, filePath);
      } catch (err) {
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch (_) {}
        throw err;
      }
      return { ok: true };
    }
  });
}

function deriveBlobEncKey(secretMaterial) {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(String(secretMaterial || ''), 'utf8'),
      Buffer.from('toscan-pri-ledger-salt-v1', 'utf8'),
      Buffer.from('toscan-pri-aes256gcm-v1', 'utf8'),
      32
    )
  );
}

function encryptLedgerState(snapshot, encKey, aadPath) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  cipher.setAAD(Buffer.from(String(aadPath), 'utf8'));
  const plaintext = JSON.stringify(snapshot);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
}

function decryptLedgerState(envelope, encKey, aadPath) {
  const parts = String(envelope || '').trim().split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Formato cifrato ledger PRI su Blob non valido');
  }
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ct = Buffer.from(parts[3], 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Parametri AES-GCM ledger PRI non validi');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
  decipher.setAAD(Buffer.from(String(aadPath), 'utf8'));
  decipher.setAuthTag(tag);
  const jsonStr = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  const parsed = JSON.parse(jsonStr);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Struttura ledger PRI decifrata non valida');
  }
  return parsed;
}

/**
 * Store persistente cifrato AES-256-GCM su Vercel Blob privato (ottimistic lock ETag if-match).
 */
function createBlobLedgerStore({
  token,
  encryptionKey = '',
  pathname = 'toscan-pri/ledger-state.enc',
  fetchImpl = globalThis.fetch
}) {
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!cleanToken) {
    const err = new Error('BLOB_READ_WRITE_TOKEN non configurato');
    err.statusCode = 503;
    throw err;
  }
  const cleanPath = String(pathname || 'toscan-pri/ledger-state.enc').replace(/^\/+/, '');
  const encKey = deriveBlobEncKey((encryptionKey || '').trim() || cleanToken);

  return createWrappedLedgerStore({
    mode: 'vercel_blob',
    maxRetries: 5,
    async readState() {
      const listUrl = `https://blob.vercel-storage.com?prefix=${encodeURIComponent(cleanPath)}&limit=10`;
      const listRes = await fetchImpl(listUrl, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${cleanToken}`,
          'x-api-version': '7'
        },
        cache: 'no-store',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
      if (!listRes || !listRes.ok) {
        const txt = listRes && typeof listRes.text === 'function' ? await listRes.text().catch(() => '') : '';
        const err = new Error(`Vercel Blob LIST HTTP ${listRes && listRes.status}: ${txt.slice(0, 160)}`);
        err.statusCode = 503;
        throw err;
      }
      const listJson = await listRes.json();
      const blobs = Array.isArray(listJson && listJson.blobs) ? listJson.blobs : [];
      const exact = blobs.find(b => b && b.pathname === cleanPath) || null;
      if (!exact || !exact.url) {
        return { mem: createMemoryLedgerStore(), meta: { etag: null, isInitialWrite: true } };
      }

      const sep = exact.url.includes('?') ? '&' : '?';
      const dlRes = await fetchImpl(`${exact.url}${sep}ts=${Date.now()}`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${cleanToken}`
        },
        cache: 'no-store',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
      if (!dlRes || !dlRes.ok) {
        const txt = dlRes && typeof dlRes.text === 'function' ? await dlRes.text().catch(() => '') : '';
        const err = new Error(`Vercel Blob GET HTTP ${dlRes && dlRes.status}: ${txt.slice(0, 160)}`);
        err.statusCode = 503;
        throw err;
      }
      const etag = dlRes.headers && typeof dlRes.headers.get === 'function'
        ? (dlRes.headers.get('etag') || exact.etag || null)
        : (exact.etag || null);
      const raw = await dlRes.text();
      if (!raw.trim()) {
        const err = new Error('Blob ledger esistente ma vuoto o troncato: lettura interrotta fail-closed');
        err.statusCode = 503;
        throw err;
      }
      const parsed = decryptLedgerState(raw, encKey, cleanPath);
      return { mem: createMemoryLedgerStore(parsed), meta: { etag, isInitialWrite: false } };
    },
    async writeState(mem, meta = {}) {
      const body = encryptLedgerState(mem.getStateSnapshot(), encKey, cleanPath);
      const hasEtag = Boolean(meta && meta.etag);
      const putHeaders = {
        authorization: `Bearer ${cleanToken}`,
        'x-api-version': '7',
        'x-vercel-blob-access': 'private',
        'x-add-random-suffix': '0',
        'x-allow-overwrite': hasEtag ? '1' : '0',
        'content-type': 'text/plain; charset=utf-8'
      };
      if (hasEtag) {
        putHeaders['if-match'] = meta.etag;
      }
      const putRes = await fetchImpl(`https://blob.vercel-storage.com/${cleanPath}`, {
        method: 'PUT',
        headers: putHeaders,
        body,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
      if (putRes && (putRes.status === 412 || putRes.status === 409)) {
        return { ok: false, retry: true };
      }
      if (!putRes || !putRes.ok) {
        const txt = putRes && typeof putRes.text === 'function' ? await putRes.text().catch(() => '') : '';
        const err = new Error(`Vercel Blob PUT HTTP ${putRes && putRes.status}: ${txt.slice(0, 160)}`);
        err.statusCode = 502;
        throw err;
      }
      return { ok: true };
    }
  });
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
        project_name: (data.projectName && data.projectName !== 'Progetto non specificato')
          ? cleanText(data.projectName)
          : ((prev && prev.project_name) || cleanText(data.projectName) || 'Progetto non specificato'),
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
          roi_annual_percent: normalizeRoiPercent(
            mutation.hasExplicitRoi
              ? mutation.roiAnnualPercent
              : ((prevTx && prevTx.roi_annual_percent) || mutation.roiAnnualPercent)
          ),
          payment_trace: mutation.paymentTrace || (prevTx && prevTx.payment_trace) || mutation.paymentIntentId || mutation.checkoutSessionId || mutation.invoiceId || mutation.chargeId || resolvedTxKey,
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

        if (String(txRow.currency || 'eur').toLowerCase() === 'eur') {
          const netCents = Math.max(0, nextGross - nextRefunded);
          const derivedBoxId = deriveBoxIdFromTxKey(resolvedTxKey);
          const boxProj = resolveVerifiedProjectOrDefault(effectiveProjectId, effectiveProjectName);
          const existingBoxRows = await sbFetch(`pri_investment_boxes?box_id=eq.${encodeURIComponent(derivedBoxId)}&select=*`);
          const prevBox = Array.isArray(existingBoxRows) && existingBoxRows[0] ? existingBoxRows[0] : null;
          if (!prevBox && netCents > 0) {
            const closedAt = txRow.occurred_at || new Date().toISOString();
            const trace = txRow.payment_trace || resolvedTxKey;
            await sbFetch('pri_investment_boxes?on_conflict=box_id', {
              method: 'POST',
              headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
              body: JSON.stringify({
                box_id: derivedBoxId,
                client_code: mutation.clientCode,
                project_id: boxProj.projectId,
                capital_cents: netCents,
                roi_annual_percent: txRow.roi_annual_percent,
                payment_trace: trace,
                closed_movement_label: `${txRow.event_type || 'versamento'} (${trace})`,
                source_tx_key: resolvedTxKey,
                parent_box_id: null,
                status: 'MATURING',
                closed_at: closedAt,
                reopen_at: addTwelveMonthsIso(closedAt),
                updated_at: new Date().toISOString()
              })
            });
          } else if (prevBox && (prevBox.status === 'MATURING' || prevBox.status === 'REOPENED')) {
            await sbFetch(`pri_investment_boxes?box_id=eq.${encodeURIComponent(derivedBoxId)}&status=in.(MATURING,REOPENED)`, {
              method: 'PATCH',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify({
                capital_cents: netCents,
                project_id: mutation.hasExplicitProject ? boxProj.projectId : prevBox.project_id,
                roi_annual_percent: mutation.hasExplicitRoi ? txRow.roi_annual_percent : prevBox.roi_annual_percent,
                updated_at: new Date().toISOString()
              })
            });
          }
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
          const netAfterRefund = Math.max(0, toSafeNonNegInt(prevTx.gross_cents) - nextRefunded);
          const derivedBoxId = deriveBoxIdFromTxKey(prevTx.tx_key);
          const rootBoxes = await sbFetch(
            `pri_investment_boxes?or=(box_id.eq.${encodeURIComponent(derivedBoxId)},source_tx_key.eq.${encodeURIComponent(prevTx.tx_key)})&select=box_id,status,capital_cents`
          );
          const queue = [derivedBoxId];
          if (Array.isArray(rootBoxes)) {
            for (const rb of rootBoxes) {
              if (!rb || !rb.box_id) continue;
              queue.push(rb.box_id);
              if (rb.status === 'MATURING' || rb.status === 'REOPENED') {
                const nextCap = Math.min(toSafeNonNegInt(rb.capital_cents), netAfterRefund);
                await sbFetch(`pri_investment_boxes?box_id=eq.${encodeURIComponent(rb.box_id)}&status=in.(MATURING,REOPENED)`, {
                  method: 'PATCH',
                  headers: { Prefer: 'return=minimal' },
                  body: JSON.stringify({
                    capital_cents: nextCap,
                    updated_at: new Date().toISOString()
                  })
                });
              }
            }
          }
          // Propaga l'eventuale riduzione alle box figlie se la box sorgente era gia stata reinvestita
          const visited = new Set();
          while (queue.length > 0) {
            const parentId = queue.shift();
            if (!parentId || visited.has(parentId)) continue;
            visited.add(parentId);
            const childRows = await sbFetch(`pri_investment_boxes?parent_box_id=eq.${encodeURIComponent(parentId)}&select=box_id,status,capital_cents`);
            if (Array.isArray(childRows)) {
              for (const child of childRows) {
                if (!child || !child.box_id) continue;
                if (child.status === 'MATURING' || child.status === 'REOPENED') {
                  const nextChildCap = Math.min(toSafeNonNegInt(child.capital_cents), netAfterRefund);
                  if (nextChildCap !== toSafeNonNegInt(child.capital_cents)) {
                    await sbFetch(`pri_investment_boxes?box_id=eq.${encodeURIComponent(child.box_id)}&status=in.(MATURING,REOPENED)`, {
                      method: 'PATCH',
                      headers: { Prefer: 'return=minimal' },
                      body: JSON.stringify({
                        capital_cents: nextChildCap,
                        updated_at: new Date().toISOString()
                      })
                    });
                  }
                }
                queue.push(child.box_id);
              }
            }
          }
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
      const [clients, projects, txs, rawBoxes] = await Promise.all([
        sbFetch(`pri_clients?client_code=eq.${encodeURIComponent(code)}&select=*`),
        sbFetch(`pri_projects?client_code=eq.${encodeURIComponent(code)}&select=*`),
        sbFetch(`pri_transactions?client_code=eq.${encodeURIComponent(code)}&order=occurred_at.desc&select=*`),
        sbFetch(`pri_investment_boxes?client_code=eq.${encodeURIComponent(code)}&order=closed_at.desc&select=*`)
      ]);

      if (!Array.isArray(clients) || !Array.isArray(projects) || !Array.isArray(txs) || !Array.isArray(rawBoxes)) {
        const err = new Error('Risposta Supabase inattesa per riepilogo ledger cliente');
        err.statusCode = 502;
        throw err;
      }

      const cRow = clients[0] || null;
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

      const projectRecords = projects.map(p => ({
        projectId: p.project_id,
        projectName: p.project_name,
        phaseIndex: p.phase_index,
        phaseLabel: p.phase_label,
        phaseProgressPct: p.phase_progress_pct,
        budgetCents: Number(p.budget_cents || 0)
      }));

      const txRecords = txs.map(t => ({
        txKey: t.tx_key,
        clientCode: t.client_code,
        projectId: t.project_id,
        projectName: t.project_name,
        paymentIntentId: t.payment_intent_id || null,
        chargeId: t.charge_id || null,
        checkoutSessionId: t.checkout_session_id || null,
        invoiceId: t.invoice_id || null,
        eventType: t.event_type,
        currency: t.currency,
        grossCents: Number(t.gross_cents || 0),
        refundedCents: Number(t.refunded_cents || 0),
        roiAnnualPercent: normalizeRoiPercent(t.roi_annual_percent),
        paymentTrace: t.payment_trace || null,
        occurredAt: t.occurred_at
      }));

      const boxRecords = rawBoxes.map(b => ({
        boxId: b.box_id,
        clientCode: b.client_code,
        projectId: b.project_id,
        capitalCents: Number(b.capital_cents || 0),
        roiAnnualPercent: normalizeRoiPercent(b.roi_annual_percent),
        paymentTrace: b.payment_trace,
        closedMovementLabel: b.closed_movement_label || '',
        sourceTxKey: b.source_tx_key || '',
        parentBoxId: b.parent_box_id || '',
        status: b.status,
        closedAt: b.closed_at,
        reopenAt: b.reopen_at,
        reinvestedAt: b.reinvested_at || null,
        reinvestedIntoBoxId: b.reinvested_into_box_id || null,
        reinvestedProjectId: b.reinvested_project_id || null,
        cashoutRequestedAt: b.cashout_requested_at || null,
        cashoutAccountHolder: b.cashout_account_holder || null,
        cashoutIbanMasked: b.cashout_iban_masked || null,
        cashoutEmailId: b.cashout_email_id || null
      }));

      const investorProfile = {
        clientCode: code,
        clientName: cleanText((cRow && cRow.client_name) || code, 120),
        email: cleanText((cRow && cRow.email) || '', 160),
        stripeCustomerId: cleanId((cRow && cRow.stripe_customer_id) || ''),
        defaultPaymentMethod: (cRow && cRow.default_payment_method) || null,
        contract: (cRow && cRow.contract_accepted_at)
          ? {
              clientCode: code,
              contractVersion: cleanText(cRow.contract_version || '', 40),
              acceptedAt: cRow.contract_accepted_at,
              acceptedIp: cleanText(cRow.contract_accepted_ip || '', 80),
              contractHash: cleanText(cRow.contract_hash || '', 128),
              acceptedByName: cleanText(cRow.contract_accepted_by_name || '', 120),
              acceptedByEmail: cleanText(cRow.contract_accepted_by_email || '', 160)
            }
          : null
      };

      const projectFundingStates = await this.getProjectFundingStates(options.nowDate || new Date());
      const projectConfigs = {};
      for (const ps of projectFundingStates) {
        projectConfigs[ps.projectId] = {
          fundingCapEur: ps.fundingCapEur,
          manualSoldOut: ps.manualSoldOut,
          updatedAt: ps.updatedAt || null
        };
      }

      return computeClientLedgerSummary(clientRecord, projectRecords, txRecords, {
        ...options,
        boxRecords,
        investorProfile,
        projectFundingStates,
        projectConfigs,
        storageMode: 'supabase'
      });
    },
    async upsertBox(clientCode, data = {}) {
      const code = cleanId(clientCode);
      await this.upsertClient(code);
      const boxId = cleanId(data.boxId) || `BOX-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
      const existing = await sbFetch(`pri_investment_boxes?box_id=eq.${encodeURIComponent(boxId)}&select=box_id,client_code`);
      if (Array.isArray(existing) && existing[0] && cleanId(existing[0].client_code) !== code) {
        const err = new Error(`Box ${boxId} già associata ad un altro cliente`);
        err.statusCode = 409;
        throw err;
      }
      const proj = resolveVerifiedProjectOrDefault(data.projectId, data.projectName);
      const closedAt = data.closedAt || new Date().toISOString();
      const reopenAt = data.reopenAt || addTwelveMonthsIso(closedAt);
      const trace = cleanText(data.paymentTrace || boxId, 160);
      const row = {
        box_id: boxId,
        client_code: code,
        project_id: proj.projectId,
        capital_cents: toSafeNonNegInt(data.capitalCents),
        roi_annual_percent: normalizeRoiPercent(data.roiAnnualPercent),
        payment_trace: trace,
        closed_movement_label: cleanText(data.closedMovementLabel || `Bonifico ${trace}`, 200),
        source_tx_key: cleanText(data.sourceTxKey || '', 120) || null,
        parent_box_id: cleanId(data.parentBoxId || '') || null,
        status: ['MATURING', 'REOPENED', 'CASHED_OUT_REQUESTED', 'REINVESTED'].includes(data.status)
          ? data.status
          : 'MATURING',
        closed_at: closedAt,
        reopen_at: reopenAt,
        reinvested_at: data.reinvestedAt || null,
        reinvested_into_box_id: cleanId(data.reinvestedIntoBoxId || '') || null,
        reinvested_project_id: cleanId(data.reinvestedProjectId || '') || null,
        cashout_requested_at: data.cashoutRequestedAt || null,
        cashout_account_holder: cleanText(data.cashoutAccountHolder || '', 120) || null,
        cashout_iban_masked: cleanText(data.cashoutIbanMasked || '', 40) || null,
        cashout_email_id: cleanText(data.cashoutEmailId || '', 120) || null,
        updated_at: new Date().toISOString()
      };
      await sbFetch('pri_investment_boxes?on_conflict=box_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(row)
      });
      return normalizeBoxRecord({
        boxId: row.box_id,
        clientCode: row.client_code,
        projectId: row.project_id,
        capitalCents: row.capital_cents,
        roiAnnualPercent: row.roi_annual_percent,
        paymentTrace: row.payment_trace,
        closedMovementLabel: row.closed_movement_label,
        sourceTxKey: row.source_tx_key || '',
        parentBoxId: row.parent_box_id || '',
        status: row.status,
        closedAt: row.closed_at,
        reopenAt: row.reopen_at
      }, data.nowDate || new Date());
    },
    async getClientBox(clientCode, boxId, nowDate = new Date()) {
      const code = cleanId(clientCode);
      const bid = cleanId(boxId);
      if (!code || !bid) return null;
      const summary = await this.getClientSummary(code, { nowDate });
      return summary.investmentBoxes.find(b => b.boxId === bid) || null;
    },
    async reinvestBox({ clientCode, boxId, targetProjectId, nowDate = new Date() }) {
      const code = cleanId(clientCode);
      const bid = cleanId(boxId);
      const targetProj = getVerifiedProjectById(targetProjectId);
      if (!targetProj) {
        return { ok: false, status: 400, code: 'INVALID_PROJECT_ID', error: 'Progetto selezionato non valido' };
      }
      const validNow = toValidDate(nowDate);
      const fundingStates = await this.getProjectFundingStates(validNow);
      const targetState = fundingStates.find(p => p.projectId === targetProj.projectId);
      if (targetState && targetState.isSoldOut) {
        return { ok: false, status: 409, code: 'PROJECT_SOLD_OUT', error: `Il progetto ${targetProj.name} risulta SOLD OUT al momento.` };
      }
      const current = await this.getClientBox(code, bid, validNow);
      if (!current) {
        return { ok: false, status: 404, code: 'BOX_NOT_FOUND', error: 'Box Investimento non trovata' };
      }
      if (current.status === 'CASHED_OUT_REQUESTED') {
        return { ok: false, status: 409, code: 'BOX_ALREADY_CASHED_OUT', error: 'Incasso già richiesto per questa Box' };
      }
      if (current.status === 'REINVESTED') {
        return { ok: false, status: 409, code: 'BOX_ALREADY_REINVESTED', error: 'Questa Box è già stata reinvestita' };
      }
      if (current.status !== 'REOPENED') {
        return { ok: false, status: 409, code: 'BOX_NOT_REOPENED_YET', error: 'La Box non è ancora giunta a riapertura (+12 mesi)' };
      }
      if (current.capitalCents <= 0) {
        return { ok: false, status: 409, code: 'BOX_ZERO_CAPITAL', error: 'Capitale della Box non disponibile' };
      }
      if (
        targetProj.projectId !== current.projectId &&
        targetState &&
        targetState.fundingCapEur !== null &&
        targetState.fundingCapEur > 0
      ) {
        const capCents = Math.round(targetState.fundingCapEur * 100);
        if ((Number(targetState.raisedCents || 0) + Number(current.capitalCents || 0)) > capCents) {
          return {
            ok: false,
            status: 409,
            code: 'PROJECT_CAP_EXCEEDED',
            error: `Il capitale della Box supera la capienza residua su ${targetProj.name}.`
          };
        }
      }

      const nowIso = validNow.toISOString();
      const newBoxId = `BOX-R-${crypto.randomUUID().slice(0, 10).toUpperCase()}`;

      // Garantisce che la riga sorgente esista in pri_investment_boxes (anche per box derivate da tx storiche)
      await sbFetch('pri_investment_boxes?on_conflict=box_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify({
          box_id: bid,
          client_code: code,
          project_id: current.projectId,
          capital_cents: current.capitalCents,
          roi_annual_percent: current.roiAnnualPercent,
          payment_trace: current.paymentTrace,
          closed_movement_label: current.closedMovementLabel,
          source_tx_key: current.sourceTxKey || null,
          parent_box_id: current.parentBoxId || null,
          status: 'MATURING',
          closed_at: current.closedAt,
          reopen_at: current.reopenAt,
          updated_at: nowIso
        })
      });

      const staleBeforeIso = new Date(validNow.getTime() - CASHOUT_LOCK_TTL_MS).toISOString();

      // Transizione atomica CAS su DB: ammessa solo se ancora MATURING/REOPENED, scaduta, capitale invariato e priva di lock attivo (TTL 120s)
      const claimedRows = await sbFetch(
        `pri_investment_boxes?box_id=eq.${encodeURIComponent(bid)}&client_code=eq.${encodeURIComponent(code)}&status=in.(MATURING,REOPENED)&reopen_at=lte.${encodeURIComponent(nowIso)}&capital_cents=eq.${current.capitalCents}&or=(cashout_lock_token.is.null,cashout_locked_at.lt.${encodeURIComponent(staleBeforeIso)})&select=*`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            status: 'REINVESTED',
            reinvested_at: nowIso,
            reinvested_into_box_id: newBoxId,
            reinvested_project_id: targetProj.projectId,
            cashout_lock_token: null,
            cashout_locked_at: null,
            updated_at: nowIso
          })
        }
      );

      if (!Array.isArray(claimedRows) || claimedRows.length !== 1) {
        const latest = await this.getClientBox(code, bid, validNow);
        if (latest && latest.status === 'CASHED_OUT_REQUESTED') {
          return { ok: false, status: 409, code: 'BOX_ALREADY_CASHED_OUT', error: 'Incasso già richiesto per questa Box' };
        }
        if (latest && latest.status === 'REINVESTED') {
          return { ok: false, status: 409, code: 'BOX_ALREADY_REINVESTED', error: 'Questa Box è già stata reinvestita' };
        }
        return { ok: false, status: 409, code: 'BOX_CONFLICT', error: 'Stato Box modificato da un’altra richiesta concorrente' };
      }

      try {
        const newBox = await this.upsertBox(code, {
          boxId: newBoxId,
          projectId: targetProj.projectId,
          capitalCents: current.capitalCents,
          roiAnnualPercent: current.roiAnnualPercent,
          paymentTrace: current.paymentTrace,
          closedMovementLabel: `Reinvestimento da ${bid} (${current.paymentTrace})`,
          parentBoxId: bid,
          status: 'MATURING',
          closedAt: nowIso,
          reopenAt: addTwelveMonthsIso(nowIso),
          nowDate: validNow
        });
        return { ok: true, sourceBoxId: bid, newBox };
      } catch (err) {
        // Compensazione automatica se la creazione della Box figlia fallisce dopo il PATCH padre
        await sbFetch(
          `pri_investment_boxes?box_id=eq.${encodeURIComponent(bid)}&client_code=eq.${encodeURIComponent(code)}&reinvested_into_box_id=eq.${encodeURIComponent(newBoxId)}`,
          {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({
              status: 'MATURING',
              reinvested_at: null,
              reinvested_into_box_id: null,
              reinvested_project_id: null,
              updated_at: new Date().toISOString()
            })
          }
        ).catch((compErr) => {
          console.error('[pri-stripe-ledger] Errore compensazione rollback reinvestBox:', {
            clientCode: code,
            boxId: bid,
            newBoxId,
            error: compErr && compErr.message
          });
        });
        throw err;
      }
    },
    async claimBoxForCashout({ clientCode, boxId, nowDate = new Date(), claimToken = '' }) {
      const code = cleanId(clientCode);
      const bid = cleanId(boxId);
      const validNow = toValidDate(nowDate);
      const current = await this.getClientBox(code, bid, validNow);
      if (!current) {
        return { ok: false, status: 404, code: 'BOX_NOT_FOUND', error: 'Box Investimento non trovata' };
      }
      if (current.status === 'CASHED_OUT_REQUESTED') {
        return { ok: false, status: 409, code: 'BOX_ALREADY_CASHED_OUT', error: 'Incasso già richiesto per questa Box' };
      }
      if (current.status === 'REINVESTED') {
        return { ok: false, status: 409, code: 'BOX_ALREADY_REINVESTED', error: 'Questa Box è già stata reinvestita' };
      }
      if (current.status !== 'REOPENED') {
        return { ok: false, status: 409, code: 'BOX_NOT_REOPENED_YET', error: 'La Box non è ancora giunta a riapertura (+12 mesi)' };
      }
      if (current.capitalCents <= 0) {
        return { ok: false, status: 409, code: 'BOX_ZERO_CAPITAL', error: 'Capitale della Box non disponibile' };
      }

      const nowIso = validNow.toISOString();
      const token = cleanText(claimToken || '', 120) || crypto.randomUUID();

      // Garantisce l'esistenza della riga prima del lock atomico su DB
      await sbFetch('pri_investment_boxes?on_conflict=box_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify({
          box_id: bid,
          client_code: code,
          project_id: current.projectId,
          capital_cents: current.capitalCents,
          roi_annual_percent: current.roiAnnualPercent,
          payment_trace: current.paymentTrace,
          closed_movement_label: current.closedMovementLabel,
          source_tx_key: current.sourceTxKey || null,
          parent_box_id: current.parentBoxId || null,
          status: 'MATURING',
          closed_at: current.closedAt,
          reopen_at: current.reopenAt,
          updated_at: nowIso
        })
      });

      const staleBeforeIso = new Date(validNow.getTime() - CASHOUT_LOCK_TTL_MS).toISOString();
      const claimed = await sbFetch(
        `pri_investment_boxes?box_id=eq.${encodeURIComponent(bid)}&client_code=eq.${encodeURIComponent(code)}&status=in.(MATURING,REOPENED)&reopen_at=lte.${encodeURIComponent(nowIso)}&or=(cashout_lock_token.is.null,cashout_locked_at.lt.${encodeURIComponent(staleBeforeIso)})&select=*`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            cashout_lock_token: token,
            cashout_locked_at: nowIso,
            updated_at: nowIso
          })
        }
      );

      if (!Array.isArray(claimed) || claimed.length !== 1) {
        const latest = await this.getClientBox(code, bid, validNow);
        if (latest && latest.status === 'CASHED_OUT_REQUESTED') {
          return { ok: false, status: 409, code: 'BOX_ALREADY_CASHED_OUT', error: 'Incasso già richiesto per questa Box' };
        }
        if (latest && latest.status === 'REINVESTED') {
          return { ok: false, status: 409, code: 'BOX_ALREADY_REINVESTED', error: 'Questa Box è già stata reinvestita' };
        }
        if (latest && latest.status !== 'REOPENED') {
          return { ok: false, status: 409, code: 'BOX_NOT_REOPENED_YET', error: 'La Box non è ancora giunta a riapertura (+12 mesi)' };
        }
        return { ok: false, status: 409, code: 'BOX_CASHOUT_IN_PROGRESS', error: 'Richiesta di incasso già in corso per questa Box' };
      }

      const row = claimed[0];
      const reopenMs = Date.parse(row.reopen_at);
      if (!Number.isFinite(reopenMs) || reopenMs > validNow.getTime()) {
        await this.releaseBoxCashoutClaim({ clientCode: code, boxId: bid, claimToken: token }).catch((relErr) => {
          console.error('[pri-stripe-ledger] Errore rilascio lock claimBoxForCashout:', {
            clientCode: code,
            boxId: bid,
            error: relErr && relErr.message
          });
        });
        return { ok: false, status: 409, code: 'BOX_NOT_REOPENED_YET', error: 'La Box non è ancora giunta a riapertura (+12 mesi)' };
      }

      return { ok: true, claimToken: token, box: current };
    },
    async releaseBoxCashoutClaim({ clientCode, boxId, claimToken = '' }) {
      const code = cleanId(clientCode);
      const bid = cleanId(boxId);
      const token = cleanText(claimToken || '', 120);
      if (!code || !bid || !token) return { ok: true, released: false };
      await sbFetch(
        `pri_investment_boxes?box_id=eq.${encodeURIComponent(bid)}&client_code=eq.${encodeURIComponent(code)}&cashout_lock_token=eq.${encodeURIComponent(token)}`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({
            cashout_lock_token: null,
            cashout_locked_at: null,
            updated_at: new Date().toISOString()
          })
        }
      );
      return { ok: true, released: true };
    },
    async markBoxCashedOutRequested({ clientCode, boxId, accountHolder, ibanMasked, cashoutEmailId, nowDate = new Date(), claimToken = '', expectedCapitalCents = null }) {
      const code = cleanId(clientCode);
      const bid = cleanId(boxId);
      const validNow = toValidDate(nowDate);
      const nowIso = validNow.toISOString();
      const token = cleanText(claimToken || '', 120);

      let activeToken = token;
      if (!activeToken) {
        const claimed = await this.claimBoxForCashout({ clientCode: code, boxId: bid, nowDate: validNow });
        if (!claimed || !claimed.ok) return claimed;
        activeToken = claimed.claimToken;
      }

      const capFilter = Number.isInteger(expectedCapitalCents) && expectedCapitalCents > 0
        ? `&capital_cents=eq.${expectedCapitalCents}`
        : '&capital_cents=gt.0';

      const updatedRows = await sbFetch(
        `pri_investment_boxes?box_id=eq.${encodeURIComponent(bid)}&client_code=eq.${encodeURIComponent(code)}&cashout_lock_token=eq.${encodeURIComponent(activeToken)}&status=in.(MATURING,REOPENED)${capFilter}&select=*`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            status: 'CASHED_OUT_REQUESTED',
            cashout_requested_at: nowIso,
            cashout_account_holder: cleanText(accountHolder || '', 120),
            cashout_iban_masked: cleanText(ibanMasked || '', 40),
            cashout_email_id: cleanText(cashoutEmailId || '', 120),
            cashout_lock_token: null,
            cashout_locked_at: null,
            updated_at: nowIso
          })
        }
      );

      if (!Array.isArray(updatedRows) || updatedRows.length !== 1) {
        // Se non era stato passato un claimToken esterno (nessuna mail gia inviata), rilascia il lock;
        // se invece il claimToken era gia stato usato per inviare la mail, mantiene il lock per evitare doppi invii su retry.
        if (!token) {
          await this.releaseBoxCashoutClaim({ clientCode: code, boxId: bid, claimToken: activeToken }).catch((relErr) => {
            console.error('[pri-stripe-ledger] Errore rilascio lock markBoxCashedOutRequested:', {
              clientCode: code,
              boxId: bid,
              error: relErr && relErr.message
            });
          });
        }
        return { ok: false, status: 409, code: 'BOX_CASHOUT_CONFLICT', error: 'Impossibile completare l’incasso della Box: stato o capitale modificato durante l’operazione' };
      }

      const updated = await this.getClientBox(code, bid, validNow);
      return { ok: true, box: updated };
    },
    async getInvestorProfile(clientCode) {
      const code = cleanId(clientCode);
      const rows = await sbFetch(`pri_clients?client_code=eq.${encodeURIComponent(code)}&select=*`);
      const c = Array.isArray(rows) && rows[0] ? rows[0] : null;
      return {
        clientCode: code,
        clientName: cleanText((c && c.client_name) || code, 120),
        email: cleanText((c && c.email) || '', 160),
        stripeCustomerId: cleanId((c && c.stripe_customer_id) || ''),
        defaultPaymentMethod: (c && c.default_payment_method) || null,
        contract: (c && c.contract_accepted_at)
          ? {
              clientCode: code,
              contractVersion: cleanText(c.contract_version || '', 40),
              acceptedAt: c.contract_accepted_at,
              acceptedIp: cleanText(c.contract_accepted_ip || '', 80),
              contractHash: cleanText(c.contract_hash || '', 128),
              acceptedByName: cleanText(c.contract_accepted_by_name || '', 120),
              acceptedByEmail: cleanText(c.contract_accepted_by_email || '', 160)
            }
          : null
      };
    },
    async acceptInvestorContract(clientCode, contractData = {}) {
      const code = cleanId(clientCode);
      const existing = await this.getInvestorProfile(code);
      if (existing && existing.contract && existing.contract.acceptedAt) {
        const err = new Error('Contratto di Investimento già sottoscritto per questo investitore.');
        err.statusCode = 409;
        err.code = 'CONTRACT_ALREADY_ACCEPTED';
        throw err;
      }
      await this.upsertClient(code, {
        clientName: contractData.acceptedByName
      });
      const nextContract = {
        clientCode: code,
        contractVersion: cleanText(contractData.contractVersion || '', 40),
        acceptedAt: contractData.acceptedAt || new Date().toISOString(),
        acceptedIp: cleanText(contractData.acceptedIp || 'unknown', 80),
        contractHash: cleanText(contractData.contractHash || '', 128),
        acceptedByName: cleanText(contractData.acceptedByName || '', 120),
        acceptedByEmail: cleanText(contractData.acceptedByEmail || '', 160).toLowerCase()
      };
      const patched = await sbFetch(`pri_clients?client_code=eq.${encodeURIComponent(code)}&contract_accepted_at=is.null&select=client_code`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          contract_version: nextContract.contractVersion,
          contract_accepted_at: nextContract.acceptedAt,
          contract_accepted_ip: nextContract.acceptedIp,
          contract_hash: nextContract.contractHash,
          contract_accepted_by_name: nextContract.acceptedByName,
          contract_accepted_by_email: nextContract.acceptedByEmail,
          updated_at: new Date().toISOString()
        })
      });
      if (!Array.isArray(patched) || patched.length !== 1) {
        const err = new Error('Contratto di Investimento già sottoscritto per questo investitore.');
        err.statusCode = 409;
        err.code = 'CONTRACT_ALREADY_ACCEPTED';
        throw err;
      }
      return nextContract;
    },
    async updateInvestorStripe(clientCode, { stripeCustomerId, defaultPaymentMethod } = {}) {
      const code = cleanId(clientCode);
      await this.upsertClient(code);
      const patch = { updated_at: new Date().toISOString() };
      if (typeof stripeCustomerId === 'string' && stripeCustomerId.trim()) {
        patch.stripe_customer_id = cleanId(stripeCustomerId);
      }
      if (defaultPaymentMethod !== undefined) {
        patch.default_payment_method = defaultPaymentMethod || null;
      }
      await sbFetch(`pri_clients?client_code=eq.${encodeURIComponent(code)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify(patch)
      });
      return {
        clientCode: code,
        stripeCustomerId: patch.stripe_customer_id || '',
        defaultPaymentMethod: patch.default_payment_method || null
      };
    },
    async getProjectFundingStates(nowDate = new Date()) {
      const [rawBoxes, rawTxs, rawConfigs] = await Promise.all([
        sbFetch('pri_investment_boxes?select=box_id,client_code,project_id,capital_cents,status,source_tx_key'),
        sbFetch('pri_transactions?select=tx_key,client_code,project_id,project_name,currency,gross_cents,refunded_cents,occurred_at'),
        sbFetch('pri_project_configs?select=*')
      ]);
      const coveredTx = new Set((Array.isArray(rawBoxes) ? rawBoxes : []).map(b => b.source_tx_key).filter(Boolean));
      const allBoxes = (Array.isArray(rawBoxes) ? rawBoxes : []).map(b => ({
        boxId: b.box_id,
        projectId: b.project_id,
        capitalCents: Number(b.capital_cents || 0),
        status: b.status
      }));
      for (const t of (Array.isArray(rawTxs) ? rawTxs : [])) {
        if (String(t.currency || 'eur').toLowerCase() !== 'eur') continue;
        if (coveredTx.has(t.tx_key)) continue;
        const net = Math.max(0, Number(t.gross_cents || 0) - Number(t.refunded_cents || 0));
        if (net <= 0) continue;
        allBoxes.push({
          boxId: deriveBoxIdFromTxKey(t.tx_key),
          projectId: t.project_id,
          projectName: t.project_name,
          capitalCents: net,
          status: 'MATURING',
          closedAt: t.occurred_at || toValidDate(nowDate).toISOString()
        });
      }
      const cfgMap = {};
      for (const c of (Array.isArray(rawConfigs) ? rawConfigs : [])) {
        if (!c || !c.project_id) continue;
        cfgMap[c.project_id] = {
          fundingCapEur: c.funding_cap_eur !== null && c.funding_cap_eur !== undefined ? Number(c.funding_cap_eur) : null,
          manualSoldOut: Boolean(c.manual_sold_out),
          updatedAt: c.updated_at || null
        };
      }
      return computeProjectFundingStates(allBoxes, cfgMap);
    },
    async updateProjectFundingConfig(projectId, { fundingCapEur, manualSoldOut } = {}) {
      const proj = getVerifiedProjectById(projectId);
      if (!proj) {
        return { ok: false, status: 400, code: 'INVALID_PROJECT_ID', error: 'Progetto non valido' };
      }
      const prevConfigs = await sbFetch(`pri_project_configs?project_id=eq.${encodeURIComponent(proj.projectId)}&select=*`);
      const prev = Array.isArray(prevConfigs) && prevConfigs[0] ? prevConfigs[0] : {};
      let nextCap = prev.funding_cap_eur !== undefined && prev.funding_cap_eur !== null ? Number(prev.funding_cap_eur) : null;
      if (fundingCapEur !== undefined) {
        if (fundingCapEur === null || fundingCapEur === '') {
          nextCap = null;
        } else {
          const num = Number(fundingCapEur);
          if (!Number.isFinite(num) || num <= 0) {
            return { ok: false, status: 400, code: 'INVALID_FUNDING_CAP', error: 'Tetto raccolta non valido (lascia vuoto per illimitato)' };
          }
          nextCap = Math.round(num * 100) / 100;
        }
      }
      const nextManualSoldOut = manualSoldOut !== undefined ? Boolean(manualSoldOut) : Boolean(prev.manual_sold_out);
      const nowIso = new Date().toISOString();
      await sbFetch('pri_project_configs?on_conflict=project_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          project_id: proj.projectId,
          funding_cap_eur: nextCap,
          manual_sold_out: nextManualSoldOut,
          updated_at: nowIso
        })
      });
      const allStates = await this.getProjectFundingStates(new Date());
      return {
        ok: true,
        project: allStates.find(p => p.projectId === proj.projectId),
        projects: allStates
      };
    },
    async claimConfirmationEmail(keys = [], nowIso = new Date().toISOString()) {
      const expanded = new Set();
      for (const raw of (Array.isArray(keys) ? keys : [keys])) {
        const k = cleanId(raw);
        if (!k) continue;
        expanded.add(k);
        if (k.startsWith('pi_')) expanded.add(`pi:${k}`);
        if (k.startsWith('cs_')) expanded.add(`cs:${k}`);
        if (k.startsWith('in_')) expanded.add(`inv:${k}`);
      }
      const list = Array.from(expanded);
      if (list.length === 0) return { claimed: false };
      const inClause = list.map(k => `"${k.replace(/["\\]/g, '')}"`).join(',');
      const rows = await sbFetch(
        `pri_transactions?tx_key=in.(${encodeURIComponent(inClause)})&confirmation_email_sent_at=is.null&select=tx_key`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ confirmation_email_sent_at: nowIso, updated_at: nowIso })
        }
      );
      return { claimed: Array.isArray(rows) && rows.length >= 1 };
    },
    async releaseConfirmationEmail(keys = []) {
      const expanded = new Set();
      for (const raw of (Array.isArray(keys) ? keys : [keys])) {
        const k = cleanId(raw);
        if (!k) continue;
        expanded.add(k);
        if (k.startsWith('pi_')) expanded.add(`pi:${k}`);
        if (k.startsWith('cs_')) expanded.add(`cs:${k}`);
        if (k.startsWith('in_')) expanded.add(`inv:${k}`);
      }
      const list = Array.from(expanded);
      if (list.length === 0) return { released: false };
      const inClause = list.map(k => `"${k.replace(/["\\]/g, '')}"`).join(',');
      await sbFetch(`pri_transactions?tx_key=in.(${encodeURIComponent(inClause)})`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ confirmation_email_sent_at: null })
      });
      return { released: true };
    }
  };
}

function getDefaultLedgerStore(env = process.env) {
  const sbUrl = env.SUPABASE_URL && env.SUPABASE_URL.trim();
  const sbKey = (env.SUPABASE_SERVICE_KEY || env.SUPABASE_SECRET_KEY || env.SUPABASE_KEY || '').trim();
  if (sbUrl && sbKey) {
    return createSupabaseLedgerStore({ url: sbUrl, apiKey: sbKey });
  }
  const blobToken = (env.BLOB_READ_WRITE_TOKEN || '').trim();
  if (blobToken) {
    return createBlobLedgerStore({
      token: blobToken,
      encryptionKey: (env.PRI_CLIENT_TOKEN_SECRET || '').trim() || blobToken
    });
  }
  if (env.VERCEL === '1' || env.VERCEL_ENV === 'production') {
    const err = new Error('BLOB_READ_WRITE_TOKEN o SUPABASE_URL/SUPABASE_SERVICE_KEY obbligatori in produzione serverless');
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
  deriveBoxIdFromTxKey,
  verifyStripeSignature,
  signClientToken,
  verifyClientToken,
  parseStripeEventToMutation,
  normalizeBoxRecord,
  computeClientLedgerSummary,
  createMemoryLedgerStore,
  createFileLedgerStore,
  createBlobLedgerStore,
  createSupabaseLedgerStore,
  getDefaultLedgerStore
};
