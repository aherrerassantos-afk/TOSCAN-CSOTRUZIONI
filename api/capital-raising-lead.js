'use strict';

/**
 * Toscan Costruzioni · Capital Raising PRI Lead Endpoint
 * Server-side bridge verso SmartsBookings CRM (/api/leads) senza esporre segreti in HTML/JS.
 * Sicurezza: strict origin check, sec-fetch-site check, bounded JSON, honeypot, rate limit, XSS sanitization.
 */

const crypto = require('node:crypto');

const MAX_BODY_BYTES = 16 * 1024;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_IP = 6;
const MAX_PER_EMAIL = 4;
const rateBuckets = new Map();

const EMAIL_REGEX = /^[^\s@]{1,64}@[^\s@]{1,63}\.[^\s@]{2,24}$/;

const ALLOWED_TIERS = new Set([
  '€ 10.000 – € 25.000',
  '€ 25.000 – € 50.000',
  '€ 50.000 – € 100.000+'
]);

const ALLOWED_PROFILES = new Set([
  'Privato / Family Office',
  'Imprenditore / Società',
  'Operatore Immobiliare'
]);

const ALLOWED_PROJECTS = new Map([
  ['villa-chianti', 'Villa Chianti · Località Convertoie 31']
]);

function stripUnsafeMarkup(value, maxLen = 500) {
  return String(value == null ? '' : value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) res.setHeader(k, v);
  }
  res.end(JSON.stringify(payload));
}

function getClientIp(req) {
  const xff = req && req.headers ? req.headers['x-forwarded-for'] : '';
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  const xri = req && req.headers ? req.headers['x-real-ip'] : '';
  if (typeof xri === 'string' && xri.trim()) {
    return xri.trim();
  }
  return (req && req.socket && req.socket.remoteAddress) || '127.0.0.1';
}

function getRequestHost(req) {
  if (!req || !req.headers) return '';
  return String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
}

function isTrustedParsedUrl(parsed, req, env = process.env) {
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  const isProdRuntime = Boolean(
    env && (env.VERCEL === '1' || env.VERCEL === 'true' || String(env.NODE_ENV || '').toLowerCase() === 'production')
  );
  const isLocalHost = hostname === '127.0.0.1' || hostname === 'localhost';
  if (isLocalHost) {
    return !isProdRuntime;
  }
  if (parsed.protocol !== 'https:') {
    return false;
  }
  const host = getRequestHost(req).toLowerCase();
  if (host && parsed.host.toLowerCase() === host) {
    return true;
  }
  for (const vercelHost of [
    env && env.VERCEL_URL,
    env && env.VERCEL_BRANCH_URL,
    env && env.VERCEL_PROJECT_PRODUCTION_URL
  ]) {
    const cleanHost = String(vercelHost || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
    if (cleanHost && parsed.host.toLowerCase() === cleanHost) {
      return true;
    }
  }
  if (hostname === 'toscancostruzioni.it' || hostname === 'www.toscancostruzioni.it') {
    return true;
  }
  return false;
}

function isAllowedOrigin(req, env = process.env) {
  const headers = (req && req.headers) || {};
  const secFetchSite = String(headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return false;
  }

  const origin = String(headers.origin || '').trim();
  if (origin) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch (_) {
      return false;
    }
    return isTrustedParsedUrl(parsed, req, env);
  }

  const referer = String(headers.referer || '').trim();
  if (referer) {
    let parsedRef;
    try {
      parsedRef = new URL(referer);
    } catch (_) {
      return false;
    }
    return isTrustedParsedUrl(parsedRef, req, env);
  }

  // Require at least Origin or Referer in browser-submitted production requests unless explicitly bypassed in unit tests
  const isProdRuntime = Boolean(
    env && (env.VERCEL === '1' || env.VERCEL === 'true' || String(env.NODE_ENV || '').toLowerCase() === 'production')
  );
  return !isProdRuntime;
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  if (Buffer.isBuffer(req.rawBody)) {
    if (req.rawBody.length > maxBytes) {
      return Promise.reject(Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' }));
    }
    return Promise.resolve(req.rawBody);
  }
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) {
      return Promise.reject(Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' }));
    }
    return Promise.resolve(req.body);
  }
  if (typeof req.body === 'string') {
    const buf = Buffer.from(req.body, 'utf8');
    if (buf.length > maxBytes) {
      return Promise.reject(Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' }));
    }
    return Promise.resolve(buf);
  }
  if (req.body && typeof req.body === 'object') {
    const buf = Buffer.from(JSON.stringify(req.body), 'utf8');
    if (buf.length > maxBytes) {
      return Promise.reject(Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' }));
    }
    return Promise.resolve(buf);
  }

  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        chunks.length = 0;
        if (typeof req.resume === 'function') req.resume();
        reject(Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    const serializedLen = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
    if (serializedLen > maxBytes) {
      throw Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' });
    }
    return req.body;
  }
  const buf = await readRawBody(req, maxBytes);
  const raw = buf.toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (_) {
    throw Object.assign(new Error('INVALID_JSON'), { code: 'INVALID_JSON' });
  }
}

function checkRateLimit(ip, email, store = rateBuckets) {
  const now = Date.now();
  const keys = [
    { key: `ip:${ip || 'unknown'}`, max: MAX_PER_IP },
    { key: `email:${email}`, max: MAX_PER_EMAIL }
  ];
  for (const { key, max } of keys) {
    const entry = store.get(key);
    if (!entry) continue;
    if (now - entry.windowStart > RATE_WINDOW_MS) {
      store.delete(key);
      continue;
    }
    if (entry.count >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.windowStart + RATE_WINDOW_MS - now) / 1000));
      return { blocked: true, retryAfterSec };
    }
  }
  return { blocked: false };
}

function recordRateLimit(ip, email, store = rateBuckets) {
  const now = Date.now();
  for (const key of [`ip:${ip || 'unknown'}`, `email:${email}`]) {
    const entry = store.get(key);
    if (!entry || now - entry.windowStart > RATE_WINDOW_MS) {
      store.set(key, { count: 1, windowStart: now });
    } else {
      entry.count += 1;
      store.set(key, entry);
    }
  }
  if (store.size > 5000) {
    for (const [k, v] of store.entries()) {
      if (now - v.windowStart > RATE_WINDOW_MS) store.delete(k);
    }
  }
}

function validatePayload(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Formato richiesta non valido.' };
  }

  const honeypot = String(input.website || input.company_url || '').trim();
  if (honeypot.length > 0) {
    return { ok: true, honeypot: true };
  }

  if (input.privacy_accepted !== true) {
    return { ok: false, error: 'Accetta l\'informativa Privacy GDPR prima di inviare la richiesta.' };
  }

  const fullName = stripUnsafeMarkup(input.full_name, 120);
  const email = stripUnsafeMarkup(input.email, 120).toLowerCase();
  const phone = stripUnsafeMarkup(input.phone || '', 40);
  const ticketTier = stripUnsafeMarkup(input.ticket_tier || '', 48);
  const investorProfile = stripUnsafeMarkup(input.investor_profile || 'Privato / Family Office', 48);
  const projectSlug = stripUnsafeMarkup(input.project_slug || 'villa-chianti', 64).toLowerCase();
  const notes = stripUnsafeMarkup(input.notes || '', 800);
  const lang = input.lang === 'en' ? 'en' : 'it';

  if (fullName.length < 2) {
    return { ok: false, error: 'Inserisci nome e cognome validi (minimo 2 caratteri).' };
  }
  if (!EMAIL_REGEX.test(email)) {
    return { ok: false, error: 'Inserisci un indirizzo email valido.' };
  }
  if (phone && phone.replace(/[^\d]/g, '').length < 6) {
    return { ok: false, error: 'Il numero di telefono indicato non risulta valido.' };
  }
  if (!ALLOWED_TIERS.has(ticketTier)) {
    return { ok: false, error: 'Seleziona una fascia indicativa di partecipazione valida.' };
  }
  if (!ALLOWED_PROFILES.has(investorProfile)) {
    return { ok: false, error: 'Seleziona un profilo valido.' };
  }
  if (!ALLOWED_PROJECTS.has(projectSlug)) {
    return { ok: false, error: 'Progetto selezionato non riconosciuto.' };
  }

  const nameParts = fullName.split(/\s+/).filter(Boolean);
  const firstName = nameParts[0] || 'Richiedente';
  const lastName = nameParts.slice(1).join(' ') || '-';

  return {
    ok: true,
    honeypot: false,
    record: {
      reference: `CR-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      project_slug: projectSlug,
      project_title: ALLOWED_PROJECTS.get(projectSlug),
      full_name: fullName,
      first_name: firstName,
      last_name: lastName,
      email,
      phone,
      ticket_tier: ticketTier,
      investor_profile: investorProfile,
      notes,
      lang,
      privacy_accepted_at: new Date().toISOString()
    }
  };
}

async function handler(req, res, options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, data: null, error: 'Metodo non consentito.' }, { Allow: 'POST' });
  }

  if (!isAllowedOrigin(req, env)) {
    return sendJson(res, 403, { ok: false, data: null, error: 'Origine richiesta non autorizzata.' });
  }

  let body;
  try {
    body = await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    const status = err && err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
    return sendJson(res, status, { ok: false, data: null, error: 'Payload JSON non valido o troppo grande.' });
  }

  const check = validatePayload(body);
  if (!check.ok) {
    return sendJson(res, 400, { ok: false, data: null, error: check.error });
  }

  if (check.honeypot) {
    return sendJson(res, 202, {
      ok: true,
      data: { id: 'accepted', persistence: 'discarded' },
      error: null
    });
  }

  const clientIp = getClientIp(req);
  const store = options.rateLimitStore || rateBuckets;
  if (!options.bypassRateLimit) {
    const rl = checkRateLimit(clientIp, check.record.email, store);
    if (rl.blocked) {
      return sendJson(
        res,
        429,
        { ok: false, data: null, error: 'Troppe richieste inviate in pochi minuti. Riprova tra poco.' },
        { 'Retry-After': String(rl.retryAfterSec) }
      );
    }
  }

  if (typeof fetchImpl !== 'function') {
    return sendJson(res, 503, { ok: false, data: null, error: 'Servizio di inoltro temporaneamente non disponibile.' });
  }

  const rec = check.record;
  const sbLeadsUrl = String(env.SMARTSBOOKINGS_LEADS_URL || 'https://smartsbookings.com/api/leads').trim();
  const compiledMessage = [
    `[CAPITAL RAISING PRI · ${rec.reference}]`,
    `Progetto: ${rec.project_title} (${rec.project_slug})`,
    `Profilo: ${rec.investor_profile}`,
    `Fascia indicativa: ${rec.ticket_tier}`,
    `Lingua: ${rec.lang.toUpperCase()}`,
    `Consenso GDPR: SI (${rec.privacy_accepted_at})`,
    rec.notes ? `Note: ${rec.notes}` : 'Note: -',
    'Origine: toscancostruzioni.it/capital-raising'
  ].join('\n');

  try {
    const upstreamRes = await fetchImpl(sbLeadsUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        firstName: rec.first_name,
        lastName: rec.last_name,
        email: rec.email,
        phone: rec.phone || '',
        propertyName: `Capital Raising PRI · ${rec.project_title}`,
        propertyCity: 'Greve in Chianti (FI)',
        source: 'TOSCAN_CAPITAL_RAISING',
        message: compiledMessage
      }),
      signal: AbortSignal.timeout(8000)
    });

    if (!upstreamRes.ok) {
      return sendJson(res, 502, {
        ok: false,
        data: null,
        error: 'Servizio CRM temporaneamente non raggiungibile. Riprova tra poco o scrivi a toscancostruzioni@bluearroyo.it.'
      });
    }

    const upstreamJson = await upstreamRes.json().catch(() => ({}));
    if (!options.bypassRateLimit) {
      recordRateLimit(clientIp, rec.email, store);
    }

    // Optional secondary sync to Holding if configured via server-only environment variables
    const holdingUrl = String(env.HOLDING_API_URL || '').trim().replace(/\/+$/, '');
    const holdingSecret = String(env.HOLDING_API_SECRET || '').trim();
    if (holdingUrl && holdingSecret) {
      try {
        await fetchImpl(`${holdingUrl}/api/crm/prospect-sync`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-holding-secret': holdingSecret
          },
          body: JSON.stringify({
            brand: 'toscan',
            channel: 'TOSCAN_CAPITAL_RAISING',
            reference: rec.reference,
            contactName: rec.full_name,
            email: rec.email,
            phone: rec.phone || null,
            city: 'Greve in Chianti (FI)',
            notes: compiledMessage
          }),
          signal: AbortSignal.timeout(3000)
        });
      } catch (_) {}
    }

    return sendJson(res, 201, {
      ok: true,
      data: {
        lead_id: upstreamJson.leadId || rec.reference,
        reference: rec.reference,
        project_slug: rec.project_slug,
        privacy_accepted_at: rec.privacy_accepted_at
      },
      error: null
    });
  } catch (_) {
    return sendJson(res, 503, {
      ok: false,
      data: null,
      error: 'Connessione al CRM temporaneamente non disponibile. Riprova tra poco.'
    });
  }
}

module.exports = handler;
module.exports.isAllowedOrigin = isAllowedOrigin;
module.exports.validatePayload = validatePayload;
module.exports.stripUnsafeMarkup = stripUnsafeMarkup;
