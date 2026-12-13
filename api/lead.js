'use strict';
/**
 * api/lead.js — Endpoint pubblico acquisizione lead Toscan Costruzioni
 *
 * Riceve i form pubblici di toscancostruzioni.it, valida/sanitizza gli input,
 * applica protezione honeypot anti-bot e rate limit per IP, e inoltra S2S
 * verso Holding (/api/shared/v1/lead-intake -> info@bluearroyo.it + CRM PBA).
 * Se TOSCAN_N8N_WEBHOOK_URL è configurata, inoltra opzionalmente lato server
 * in modalità fail-soft senza mai bloccare la consegna principale.
 */

const DEFAULT_HOLDING_LEAD_INTAKE_URL = 'https://palazzina-holding-blue-arroyo.vercel.app/api/shared/v1/lead-intake';
const ALLOWED_HOLDING_HOSTS = new Set([
  'palazzina-holding-blue-arroyo.vercel.app',
  'holding.bluearroyo.it',
  'www.holding.bluearroyo.it'
]);
const ALLOWED_N8N_HOSTS = new Set([
  'aherreras.app.n8n.cloud'
]);

const MAX_BODY_BYTES = 32 * 1024; // 32 KiB
const BODY_READ_TIMEOUT_MS = 10 * 1000;
const HOLDING_TIMEOUT_MS = 10000;
const N8N_TIMEOUT_MS = 4000;
const RATE_WINDOW_MS = 60 * 1000;
const DEFAULT_RATE_LIMIT = 20;
const MAX_RATE_BUCKETS = 500;
const FORBIDDEN_META_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString', 'valueOf']);

function createMemoryRateLimiter({ maxPerWindow = DEFAULT_RATE_LIMIT, windowMs = RATE_WINDOW_MS } = {}) {
  const buckets = new Map();
  return {
    check(ip, nowMs = Date.now()) {
      if (buckets.size >= MAX_RATE_BUCKETS) {
        for (const [k, v] of buckets.entries()) {
          if (!v || v.resetAt <= nowMs) buckets.delete(k);
        }
        if (buckets.size >= MAX_RATE_BUCKETS) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) buckets.delete(oldestKey);
        }
      }
      const key = String(ip || 'unknown');
      let bucket = buckets.get(key);
      if (!bucket || bucket.resetAt <= nowMs) {
        bucket = { count: 0, resetAt: nowMs + windowMs };
        buckets.set(key, bucket);
      }
      bucket.count += 1;
      return bucket.count <= maxPerWindow;
    },
    reset() {
      buckets.clear();
    }
  };
}

const defaultRateLimiter = createMemoryRateLimiter();

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.end(JSON.stringify(body));
}

function getHeaderCaseInsensitive(headers, targetName) {
  if (!headers || typeof headers !== 'object') return '';
  const lower = targetName.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) {
      const val = headers[k];
      return Array.isArray(val) ? String(val[0] || '') : String(val || '');
    }
  }
  return '';
}

function extractClientIp(req) {
  const vercelXff = getHeaderCaseInsensitive(req && req.headers, 'x-vercel-forwarded-for');
  if (vercelXff) {
    const first = vercelXff.split(',')[0].trim();
    if (first) return first;
  }
  const realIp = getHeaderCaseInsensitive(req && req.headers, 'x-real-ip').trim();
  if (realIp) return realIp;
  if (req && req.socket && req.socket.remoteAddress) return String(req.socket.remoteAddress);
  const xff = getHeaderCaseInsensitive(req && req.headers, 'x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0].trim();
    if (first) return first;
  }
  return 'unknown';
}

function isLocalHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function isSameOriginPost(req) {
  const origin = getHeaderCaseInsensitive(req && req.headers, 'origin').trim();
  if (!origin) return true;
  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch (_) {
    return false;
  }
  if (!isLocalHostname(originUrl.hostname) && originUrl.protocol !== 'https:') {
    return false;
  }
  const host = getHeaderCaseInsensitive(req && req.headers, 'host').trim().toLowerCase();
  if (host) {
    return originUrl.host.toLowerCase() === host;
  }
  return originUrl.hostname === 'toscancostruzioni.it' ||
    originUrl.hostname.endsWith('.toscancostruzioni.it') ||
    originUrl.hostname.endsWith('.vercel.app') ||
    isLocalHostname(originUrl.hostname);
}

function cleanScalar(val, maxLen = 200) {
  if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') return '';
  return String(val)
    .replace(/[\r\n\u0000-\u001F\u007F<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function cleanMultiline(val, maxLen = 2500) {
  if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') return '';
  return String(val)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F<>]/g, '')
    .trim()
    .slice(0, maxLen);
}

function cleanSecret(val) {
  return String(val == null ? '' : val)
    .replace(/^["']|["']$/g, '')
    .replace(/[\r\n\u0000-\u001F\u007F]+/g, '')
    .trim();
}

function isValidEmail(raw) {
  const s = cleanScalar(raw, 160).toLowerCase();
  if (!s || s.length > 160) return false;
  if (/[\r\n\s<>]/.test(s) || s.includes('..')) return false;
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(s);
}

function normalizePhone(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const cleaned = cleanScalar(String(raw), 40).replace(/[^0-9+().\s-]/g, '').trim();
  return cleaned.slice(0, 40);
}

function isValidPhone(raw) {
  if (!raw) return false;
  const digits = String(raw).replace(/\D/g, '');
  return digits.length >= 6 && digits.length <= 20;
}

function sanitizePageUrl(rawUrl) {
  const s = cleanScalar(rawUrl, 300);
  if (!s) return 'https://toscancostruzioni.it/';
  if (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\')) {
    return `https://toscancostruzioni.it${s}`;
  }
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    const allowedHost = host === 'toscancostruzioni.it' ||
      host.endsWith('.toscancostruzioni.it') ||
      host.endsWith('.vercel.app');
    if (u.protocol === 'https:' && !u.username && !u.password && !u.port && allowedHost) {
      return u.toString();
    }
  } catch (_) {}
  return 'https://toscancostruzioni.it/';
}

function resolveHoldingLeadIntakeUrl(env = process.env) {
  const raw = cleanScalar((env && env.HOLDING_LEAD_INTAKE_URL) || DEFAULT_HOLDING_LEAD_INTAKE_URL, 300);
  if (!raw) return { ok: false, error: 'HOLDING_LEAD_INTAKE_URL non configurata.' };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    return { ok: false, error: 'HOLDING_LEAD_INTAKE_URL malformata.' };
  }
  if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password) {
    return { ok: false, error: 'HOLDING_LEAD_INTAKE_URL non sicura (richiesto HTTPS standard senza credenziali).' };
  }
  if (!ALLOWED_HOLDING_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, error: 'Host HOLDING_LEAD_INTAKE_URL non consentito dalla allowlist.' };
  }
  if (parsed.pathname !== '/api/shared/v1/lead-intake') {
    return { ok: false, error: 'Path HOLDING_LEAD_INTAKE_URL non consentito.' };
  }
  return { ok: true, url: parsed.toString() };
}

function resolveN8nWebhookUrl(env = process.env) {
  const raw = cleanScalar((env && (env.TOSCAN_N8N_WEBHOOK_URL || env.N8N_LEAD_WEBHOOK_URL)) || '', 300);
  if (!raw) return { configured: false, ok: false, url: '' };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    return { configured: true, ok: false, url: '', error: 'TOSCAN_N8N_WEBHOOK_URL malformata.' };
  }
  const host = parsed.hostname.toLowerCase();
  const hostAllowed = ALLOWED_N8N_HOSTS.has(host);
  if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password || !hostAllowed) {
    return { configured: true, ok: false, url: '', error: 'TOSCAN_N8N_WEBHOOK_URL non consentita.' };
  }
  return { configured: true, ok: true, url: parsed.toString() };
}

function hasHoneypotValue(body) {
  if (!body || typeof body !== 'object') return false;
  for (const key of ['website', '_gotcha', 'hp', 'company_url']) {
    if (typeof body[key] === 'string' && body[key].trim().length > 0) {
      return true;
    }
  }
  return false;
}

function sanitizeMetadata(rawMeta, extraFields) {
  const out = Object.create(null);
  out.canale = 'FORM_TOSCAN';

  const appendScalar = (k, v) => {
    const key = cleanScalar(k, 48).replace(/[^a-zA-Z0-9_.-]/g, '_');
    if (!key || FORBIDDEN_META_KEYS.has(key) || key === 'canale') return;
    if (typeof v === 'string') {
      const cleaned = cleanScalar(v, 240);
      if (cleaned) out[key] = cleaned;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[key] = v;
    } else if (typeof v === 'boolean') {
      out[key] = v;
    }
  };

  for (const [k, v] of Object.entries(extraFields || {})) {
    if (Object.keys(out).length >= 20) break;
    if (v !== undefined && v !== null && v !== '') {
      appendScalar(k, v);
    }
  }

  if (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
    for (const [k, v] of Object.entries(rawMeta)) {
      if (Object.keys(out).length >= 20) break;
      appendScalar(k, v);
    }
  }

  return { ...out };
}

function validateLeadPayload(body, reqHeaders = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Payload JSON non valido (atteso oggetto).' };
  }

  if (hasHoneypotValue(body)) {
    return { ok: true, isBot: true };
  }

  const rawName = body.name !== undefined
    ? body.name
    : (body.nome !== undefined
      ? body.nome
      : (body.referente !== undefined ? body.referente : (body.client !== undefined ? body.client : body.cliente)));
  if (typeof rawName !== 'string') {
    return { ok: false, error: 'Nome e cognome obbligatorio.' };
  }
  const name = cleanScalar(rawName, 120);
  if (name.length < 2) {
    return { ok: false, error: 'Inserisci nome e cognome (minimo 2 caratteri).' };
  }

  if (body.email !== undefined && body.email !== null && typeof body.email !== 'string') {
    return { ok: false, error: 'Indirizzo email non valido.' };
  }
  const rawEmailInput = typeof body.email === 'string' ? body.email.trim() : '';
  if (rawEmailInput && (/[\r\n\u0000-\u001F\u007F<>]/.test(rawEmailInput) || !isValidEmail(rawEmailInput))) {
    return { ok: false, error: 'Indirizzo email non valido.' };
  }
  const email = rawEmailInput ? cleanScalar(rawEmailInput, 160).toLowerCase() : '';

  const rawPhoneField = body.phone !== undefined ? body.phone : body.telefono;
  if (rawPhoneField !== undefined && rawPhoneField !== null && typeof rawPhoneField !== 'string' && typeof rawPhoneField !== 'number') {
    return { ok: false, error: 'Numero di telefono non valido.' };
  }
  const rawPhoneInput = rawPhoneField !== undefined && rawPhoneField !== null ? String(rawPhoneField).trim() : '';
  if (rawPhoneInput.length > 40) {
    return { ok: false, error: 'Numero di telefono troppo lungo (massimo 40 caratteri).' };
  }
  const phone = rawPhoneInput ? normalizePhone(rawPhoneInput) : '';
  if (rawPhoneInput && !isValidPhone(phone)) {
    return { ok: false, error: 'Numero di telefono non valido (inserisci tra 6 e 20 cifre).' };
  }

  if (!email && !phone) {
    return { ok: false, error: 'Inserisci almeno un recapito valido (telefono/WhatsApp oppure email).' };
  }

  const project = cleanScalar(
    body.project ?? body.progetto ?? body.service ?? body.servizio ?? body.tipo ?? body.type ??
    body.tipologia ?? body.profilo_partner ?? body.micro_servizio_scelto ?? body.scaglione_scelto ?? body.azione ?? '',
    160
  );
  const city = cleanScalar(body.city ?? body.citta ?? body.zona ?? '', 100);
  const sqmRaw = body.sqm ?? body.mq ?? '';
  const sqm = cleanScalar(sqmRaw, 24);
  const goal = cleanScalar(body.goal ?? body.obiettivo ?? '', 120);
  const slot = cleanScalar(body.fascia_oraria ?? body.slot ?? '', 100);
  const source = cleanScalar(body.source ?? 'website', 80);
  const lang = cleanScalar(body.lang ?? 'it', 12).toLowerCase();

  const rawMsg = body.message !== undefined
    ? body.message
    : (body.messaggio !== undefined ? body.messaggio : (body.note !== undefined ? body.note : ''));
  let message = cleanMultiline(rawMsg, 2500);
  if (!message) {
    const summaryParts = [];
    if (project) summaryParts.push(`Progetto / Tipo: ${project}`);
    if (city) summaryParts.push(`Comune / Zona: ${city}`);
    if (sqm) summaryParts.push(`Superficie: ${sqm} m²`);
    if (goal) summaryParts.push(`Obiettivo: ${goal}`);
    if (slot) summaryParts.push(`Fascia oraria: ${slot}`);
    if (source) summaryParts.push(`Origine: ${source}`);
    message = summaryParts.join(' · ').slice(0, 2500);
  }

  const refererHeader = getHeaderCaseInsensitive(reqHeaders, 'referer');
  const pageUrl = sanitizePageUrl(body.pageUrl || body.sourceUrl || refererHeader);

  const metadata = sanitizeMetadata(body.metadata, {
    source,
    lang: lang || 'it',
    city,
    sqm,
    project,
    goal,
    slot
  });

  return {
    ok: true,
    isBot: false,
    lead: {
      site: 'toscan',
      name,
      email: email || undefined,
      phone: phone || undefined,
      service: project || 'Richiesta studio di fattibilità',
      message: message || undefined,
      pageUrl,
      metadata
    }
  };
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  if (req && req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      const buf = Buffer.from(req.body, 'utf8');
      if (buf.length > maxBytes) {
        const err = new Error('Payload troppo grande.');
        err.statusCode = 413;
        throw err;
      }
      if (!req.body.trim()) return {};
      try {
        return JSON.parse(req.body);
      } catch (_) {
        const err = new Error('JSON non valido.');
        err.statusCode = 400;
        throw err;
      }
    }
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > maxBytes) {
        const err = new Error('Payload troppo grande.');
        err.statusCode = 413;
        throw err;
      }
      const raw = req.body.toString('utf8').trim();
      if (!raw) return {};
      try {
        return JSON.parse(raw);
      } catch (_) {
        const err = new Error('JSON non valido.');
        err.statusCode = 400;
        throw err;
      }
    }
    if (typeof req.body === 'object') {
      if (Array.isArray(req.body)) {
        const err = new Error('Payload JSON non valido (atteso oggetto).');
        err.statusCode = 400;
        throw err;
      }
      let serializedBytes = 0;
      try {
        serializedBytes = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
      } catch (_) {
        const err = new Error('Payload JSON non valido.');
        err.statusCode = 400;
        throw err;
      }
      if (serializedBytes > maxBytes) {
        const err = new Error('Payload troppo grande.');
        err.statusCode = 413;
        throw err;
      }
      return req.body;
    }
  }

  if (Buffer.isBuffer(req && req.rawBody)) {
    if (req.rawBody.length > maxBytes) {
      const err = new Error('Payload troppo grande.');
      err.statusCode = 413;
      throw err;
    }
    const raw = req.rawBody.toString('utf8').trim();
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch (_) {
      const err = new Error('JSON non valido.');
      err.statusCode = 400;
      throw err;
    }
  }

  if (!req || req.readableEnded || typeof req.on !== 'function') {
    return {};
  }

  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    let settled = false;
    let timer = null;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(val);
    };
    timer = setTimeout(() => {
      const err = new Error('Timeout lettura richiesta.');
      err.statusCode = 408;
      finish(reject, err);
      if (typeof req.destroy === 'function') req.destroy();
    }, BODY_READ_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        const err = new Error('Payload troppo grande.');
        err.statusCode = 413;
        finish(reject, err);
        if (typeof req.destroy === 'function') req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return finish(resolve, {});
      try {
        finish(resolve, JSON.parse(raw));
      } catch (_) {
        const err = new Error('JSON non valido.');
        err.statusCode = 400;
        finish(reject, err);
      }
    });
    req.on('error', (err) => finish(reject, err));
    req.on('close', () => {
      const err = new Error('Connessione interrotta.');
      err.statusCode = 400;
      finish(reject, err);
    });
  });
}

async function forwardToHolding(url, secret, payload, fetchImpl) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), HOLDING_TIMEOUT_MS) : null;
  try {
    let resp;
    try {
      resp = await fetchImpl(url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-interproject-secret': secret
        },
        body: JSON.stringify(payload),
        ...(controller ? { signal: controller.signal } : {})
      });
    } catch (err) {
      const isTimeout = Boolean(err && (err.name === 'AbortError' || err.name === 'TimeoutError'));
      return {
        ok: false,
        status: isTimeout ? 504 : 502,
        error: isTimeout ? 'Timeout connessione verso hub Holding.' : 'Errore di rete verso hub Holding.'
      };
    }

    if (!resp) {
      return { ok: false, status: 502, error: 'Risposta assente da hub Holding.' };
    }
    if ((resp.status >= 300 && resp.status < 400) || resp.status === 0 || resp.type === 'opaqueredirect') {
      if (resp.body && typeof resp.body.cancel === 'function') resp.body.cancel().catch(() => {});
      return { ok: false, status: 502, error: 'Redirect non consentito da hub Holding.' };
    }

    let data = null;
    try {
      data = await resp.json();
    } catch (err) {
      const isTimeout = Boolean(err && (err.name === 'AbortError' || err.name === 'TimeoutError'));
      return {
        ok: false,
        status: isTimeout ? 504 : 502,
        error: isTimeout ? 'Timeout lettura risposta hub Holding.' : `Risposta non JSON da hub Holding (HTTP ${resp.status}).`
      };
    }

    if (!resp.ok || !data || data.ok !== true) {
      const status = resp.status === 503 ? 503 : (resp.status >= 400 && resp.status < 500 ? 400 : 502);
      return {
        ok: false,
        status,
        error: cleanScalar((data && data.error) || `Errore hub Holding (HTTP ${resp.status}).`, 180)
      };
    }

    return {
      ok: true,
      status: resp.status,
      leadId: cleanScalar(data.leadId || '', 80) || null,
      partial: Boolean(data.partial)
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function forwardToN8nFailSoft(n8nUrl, rawBody, leadPayload, fetchImpl) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), N8N_TIMEOUT_MS) : null;
  try {
    const resp = await fetchImpl(n8nUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...leadPayload,
        rawSource: cleanScalar((rawBody && rawBody.source) || '', 80)
      }),
      ...(controller ? { signal: controller.signal } : {})
    });
    if (resp && resp.body && typeof resp.body.cancel === 'function') {
      resp.body.cancel().catch(() => {});
    }
    if (!resp || (resp.status >= 300 && resp.status < 400) || resp.status === 0 || resp.type === 'opaqueredirect' || !resp.ok) {
      console.warn('[api/lead] Inoltro opzionale n8n HTTP non ok (fail-soft):', resp ? resp.status : 'no-response');
      return { attempted: true, ok: false };
    }
    return { attempted: true, ok: true };
  } catch (err) {
    console.warn('[api/lead] Inoltro opzionale n8n fallito (fail-soft):', err && err.message);
    return { attempted: true, ok: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function createLeadHandler(deps = {}) {
  const rateLimiter = deps.rateLimiter || defaultRateLimiter;
  const nowMsFn = typeof deps.nowMs === 'function' ? deps.nowMs : () => Date.now();

  return async function leadHandler(req, res) {
    if (String((req && req.method) || '').toUpperCase() !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendJson(res, 405, { ok: false, error: 'Metodo non consentito (usa POST).' });
    }

    if (!isSameOriginPost(req)) {
      return sendJson(res, 403, { ok: false, error: 'Origine richiesta non autorizzata.' });
    }

    const clientIp = extractClientIp(req);
    if (!rateLimiter.check(clientIp, nowMsFn())) {
      res.setHeader('Retry-After', '60');
      return sendJson(res, 429, { ok: false, error: 'Troppe richieste inviate. Riprova tra un minuto.' });
    }

    let body;
    try {
      body = await readJsonBody(req, MAX_BODY_BYTES);
    } catch (err) {
      return sendJson(res, (err && err.statusCode) || 400, {
        ok: false,
        error: (err && err.message) || 'Corpo della richiesta non valido.'
      });
    }

    const validation = validateLeadPayload(body, req && req.headers);
    if (!validation.ok) {
      return sendJson(res, 400, { ok: false, error: validation.error });
    }
    if (validation.isBot) {
      return sendJson(res, 200, { ok: true, filtered: true });
    }

    const env = deps.env || process.env;
    const secret = cleanSecret(env.INTERPROJECT_SYNC_SECRET || env.INTERPROJECT_SECRET);
    if (!secret) {
      return sendJson(res, 503, {
        ok: false,
        code: 'MISSING_INTERPROJECT_SECRET',
        error: 'Servizio acquisizione contatti temporaneamente non configurato.'
      });
    }

    const holdingUrlRes = resolveHoldingLeadIntakeUrl(env);
    if (!holdingUrlRes.ok) {
      return sendJson(res, 503, {
        ok: false,
        code: 'INVALID_HOLDING_URL',
        error: holdingUrlRes.error
      });
    }

    const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      return sendJson(res, 500, { ok: false, error: 'Runtime HTTP fetch non disponibile.' });
    }

    const n8nConfig = resolveN8nWebhookUrl(env);
    const holdingPromise = forwardToHolding(holdingUrlRes.url, secret, validation.lead, fetchImpl);
    const n8nPromise = n8nConfig.configured && n8nConfig.ok
      ? forwardToN8nFailSoft(n8nConfig.url, body, validation.lead, fetchImpl)
      : Promise.resolve({ attempted: false, ok: false });

    const [holdingRes, n8nRes] = await Promise.all([holdingPromise, n8nPromise]);
    if (!holdingRes.ok) {
      console.warn('[api/lead] Consegna Holding fallita:', holdingRes.status, holdingRes.error);
      return sendJson(res, holdingRes.status || 502, {
        ok: false,
        error: holdingRes.error || 'Impossibile consegnare la richiesta al CRM.'
      });
    }
    if (holdingRes.partial) {
      console.warn('[api/lead] Consegna parziale Holding (HTTP 207) leadId=' + (holdingRes.leadId || 'n/a'));
    }

    return sendJson(res, 200, {
      ok: true,
      leadId: holdingRes.leadId,
      partial: holdingRes.partial,
      holdingStatus: holdingRes.status,
      n8n: n8nRes
    });
  };
}

const handler = createLeadHandler();
handler.createLeadHandler = createLeadHandler;
handler.createMemoryRateLimiter = createMemoryRateLimiter;
handler.validateLeadPayload = validateLeadPayload;
handler.resolveHoldingLeadIntakeUrl = resolveHoldingLeadIntakeUrl;
handler.resolveN8nWebhookUrl = resolveN8nWebhookUrl;
handler.DEFAULT_HOLDING_LEAD_INTAKE_URL = DEFAULT_HOLDING_LEAD_INTAKE_URL;
handler.ALLOWED_HOLDING_HOSTS = ALLOWED_HOLDING_HOSTS;
handler.ALLOWED_N8N_HOSTS = ALLOWED_N8N_HOSTS;

module.exports = handler;
