'use strict';

const {
  verifyStripeSignature,
  getDefaultLedgerStore
} = require('../lib/pri-stripe-ledger');

const MAX_BODY_BYTES = 1048576; // 1 MiB

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.end(JSON.stringify(body));
}

async function readRawBody(req) {
  if (Buffer.isBuffer(req.rawBody)) {
    if (req.rawBody.length > MAX_BODY_BYTES) {
      const err = new Error('Payload troppo grande');
      err.statusCode = 413;
      throw err;
    }
    return req.rawBody;
  }
  if (typeof req.rawBody === 'string') {
    const buf = Buffer.from(req.rawBody, 'utf8');
    if (buf.length > MAX_BODY_BYTES) {
      const err = new Error('Payload troppo grande');
      err.statusCode = 413;
      throw err;
    }
    return buf;
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('Payload troppo grande');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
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

function createWebhookHandler(deps = {}) {
  return async function stripeWebhookHandler(req, res) {
    if (String(req.method || '').toUpperCase() !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendJson(res, 405, { error: 'Metodo non consentito' });
    }

    const env = deps.env || process.env;
    const webhookSecret = (env.STRIPE_WEBHOOK_SECRET || '').trim();
    if (!webhookSecret) {
      return sendJson(res, 503, { error: 'STRIPE_WEBHOOK_SECRET non configurato' });
    }

    let rawBody;
    try {
      rawBody = await readRawBody(req);
    } catch (err) {
      console.error('[stripe-webhook] Errore lettura rawBody:', err && err.message);
      return sendJson(res, (err && err.statusCode) || 400, { error: (err && err.message) || 'Impossibile leggere rawBody' });
    }

    const sigHeader = getHeaderCaseInsensitive(req.headers, 'stripe-signature');
    const nowSeconds = typeof deps.nowSeconds === 'function'
      ? deps.nowSeconds()
      : Math.floor(Date.now() / 1000);

    const sigCheck = verifyStripeSignature(rawBody, sigHeader, webhookSecret, nowSeconds);
    if (!sigCheck.ok) {
      return sendJson(res, sigCheck.status || 400, { error: sigCheck.error, code: sigCheck.code });
    }

    let event;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch (err) {
      console.error('[stripe-webhook] JSON non valido:', err && err.message);
      return sendJson(res, 400, { error: 'JSON webhook non valido' });
    }

    try {
      const store = deps.store || getDefaultLedgerStore(env);
      const result = await store.applyStripeEvent(event);
      if (!result || !result.ok) {
        return sendJson(res, (result && result.status) || 400, { error: (result && result.error) || 'Evento non valido' });
      }
      return sendJson(res, 200, {
        received: true,
        duplicate: Boolean(result.duplicate),
        ignored: Boolean(result.ignored),
        eventId: result.eventId,
        clientCode: result.clientCode || ''
      });
    } catch (err) {
      console.error('[stripe-webhook] Errore registrazione evento:', {
        eventId: event && event.id,
        eventType: event && event.type,
        error: err && err.message
      });
      return sendJson(res, (err && err.statusCode) || 500, { error: 'Errore interno registrazione evento Stripe' });
    }
  };
}

const handler = createWebhookHandler();
handler.config = { api: { bodyParser: false } };
handler.createWebhookHandler = createWebhookHandler;

module.exports = handler;
module.exports.config = { api: { bodyParser: false } };
module.exports.createWebhookHandler = createWebhookHandler;
