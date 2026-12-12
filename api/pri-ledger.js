'use strict';

const {
  cleanId,
  verifyClientToken,
  getDefaultLedgerStore
} = require('../lib/pri-stripe-ledger');

const SESSION_ID_RE = /^cs_(test_|live_)?[A-Za-z0-9_]{8,120}$/;
const STRIPE_API_TIMEOUT_MS = 8000;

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

function parseCookies(cookieHeader) {
  const map = new Map();
  if (!cookieHeader) return map;
  for (const seg of String(cookieHeader).split(';')) {
    const idx = seg.indexOf('=');
    if (idx <= 0) continue;
    const k = seg.slice(0, idx).trim();
    let v = seg.slice(idx + 1).trim();
    try {
      v = decodeURIComponent(v);
    } catch (_) {
      continue;
    }
    map.set(k, v);
  }
  return map;
}

/**
 * Estrae il token esclusivamente da header `Authorization: Bearer ...` o cookie `tc_pri_token`
 * (mai da query string URL per evitare leakage nei log HTTP/Referer).
 */
function extractClientToken(req) {
  const auth = getHeaderCaseInsensitive(req.headers, 'authorization').trim();
  if (/^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  const cookies = parseCookies(getHeaderCaseInsensitive(req.headers, 'cookie'));
  return (cookies.get('tc_pri_token') || '').trim();
}

function createLedgerHandler(deps = {}) {
  return async function priLedgerHandler(req, res) {
    if (String(req.method || '').toUpperCase() !== 'GET') {
      res.setHeader('Allow', 'GET');
      return sendJson(res, 405, { error: 'Metodo non consentito' });
    }

    const env = deps.env || process.env;
    const stripeConfigured = Boolean(
      (env.STRIPE_SECRET_KEY || '').trim() &&
      (env.STRIPE_WEBHOOK_SECRET || '').trim()
    );

    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/api/pri-ledger', 'https://toscancostruzioni.it');
    } catch (err) {
      console.error('[pri-ledger] URL non valido:', err && err.message);
      return sendJson(res, 400, { error: 'URL richiesta non valido' });
    }

    const tokenSecret = (env.PRI_CLIENT_TOKEN_SECRET || '').trim();
    const token = extractClientToken(req);
    const nowMs = typeof deps.nowMs === 'function' ? deps.nowMs() : Date.now();
    const tokenCheck = verifyClientToken(token, tokenSecret, nowMs);

    if (!tokenCheck.ok) {
      return sendJson(res, tokenCheck.status || 401, {
        authenticated: false,
        stripeConfigured,
        error: tokenCheck.error,
        code: tokenCheck.code
      });
    }

    // Protezione Anti-IDOR: il parametro client/client_code non puo mai superare lo scope del token
    const requestedClientRaw = reqUrl.searchParams.get('client') || reqUrl.searchParams.get('client_code') || '';
    if (requestedClientRaw) {
      const requestedClient = cleanId(requestedClientRaw);
      if (requestedClient !== tokenCheck.clientCode) {
        return sendJson(res, 403, {
          authenticated: true,
          stripeConfigured,
          error: 'Accesso cross-cliente non consentito (IDOR bloccato)',
          code: 'FORBIDDEN_CLIENT_SCOPE'
        });
      }
    }

    let store;
    try {
      store = deps.store || getDefaultLedgerStore(env);
    } catch (err) {
      console.error('[pri-ledger] Configurazione store non disponibile:', err && err.message);
      return sendJson(res, (err && err.statusCode) || 503, {
        authenticated: true,
        stripeConfigured,
        error: 'Archivio ledger non disponibile'
      });
    }

    const sessionId = (reqUrl.searchParams.get('session_id') || '').trim();

    if (sessionId) {
      if (!SESSION_ID_RE.test(sessionId)) {
        return sendJson(res, 400, {
          authenticated: true,
          stripeConfigured,
          error: 'Formato session_id Stripe non valido'
        });
      }

      const stripeSecretKey = (env.STRIPE_SECRET_KEY || '').trim();
      if (!stripeSecretKey) {
        return sendJson(res, 503, {
          authenticated: true,
          stripeConfigured: false,
          error: 'STRIPE_SECRET_KEY non configurata per la verifica session_id'
        });
      }

      const fetchImpl = deps.fetchImpl || globalThis.fetch;
      let stripeRes;
      try {
        stripeRes = await fetchImpl(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
          method: 'GET',
          signal: AbortSignal.timeout(STRIPE_API_TIMEOUT_MS),
          headers: {
            Authorization: `Bearer ${stripeSecretKey}`
          }
        });
      } catch (err) {
        console.error('[pri-ledger] Errore rete verifica sessione Stripe:', {
          clientCode: tokenCheck.clientCode,
          error: err && err.message
        });
        return sendJson(res, 502, {
          authenticated: true,
          stripeConfigured,
          error: 'Errore di rete nella verifica con Stripe'
        });
      }

      if (!stripeRes || !stripeRes.ok) {
        const statusOut = stripeRes && stripeRes.status === 404 ? 404 : 502;
        return sendJson(res, statusOut, {
          authenticated: true,
          stripeConfigured,
          error: 'Verifica sessione Stripe non riuscita'
        });
      }

      let sessionObj;
      try {
        sessionObj = await stripeRes.json();
      } catch (err) {
        console.error('[pri-ledger] Risposta JSON Stripe non valida:', err && err.message);
        return sendJson(res, 502, {
          authenticated: true,
          stripeConfigured,
          error: 'Risposta Stripe non valida'
        });
      }

      const sessionMeta = (sessionObj && sessionObj.metadata && typeof sessionObj.metadata === 'object')
        ? sessionObj.metadata
        : {};
      const sessionClient = cleanId(
        sessionMeta.client_code ||
        sessionMeta.cliente_id ||
        (sessionObj && sessionObj.client_reference_id) ||
        ''
      );

      if (!sessionClient || sessionClient !== tokenCheck.clientCode) {
        return sendJson(res, 403, {
          authenticated: true,
          stripeConfigured,
          error: 'La sessione Stripe appartiene a un altro cliente',
          code: 'FORBIDDEN_SESSION_SCOPE'
        });
      }

      if (sessionObj.payment_status === 'paid') {
        try {
          const applyRes = await store.applyStripeEvent({
            id: `cs_verify_${cleanId(sessionObj.id || sessionId)}`,
            type: 'checkout.session.completed',
            created: sessionObj.created || Math.floor(nowMs / 1000),
            data: { object: sessionObj }
          });
          if (!applyRes || !applyRes.ok) {
            console.error('[pri-ledger] applyStripeEvent fallito su session_id:', {
              clientCode: tokenCheck.clientCode,
              error: applyRes && applyRes.error
            });
            return sendJson(res, (applyRes && applyRes.status) || 500, {
              authenticated: true,
              stripeConfigured,
              error: 'Impossibile registrare la sessione Stripe verificata'
            });
          }
        } catch (err) {
          console.error('[pri-ledger] Eccezione registrazione session_id:', {
            clientCode: tokenCheck.clientCode,
            error: err && err.message
          });
          return sendJson(res, 500, {
            authenticated: true,
            stripeConfigured,
            error: 'Errore interno registrazione sessione Stripe'
          });
        }
      }
    }

    try {
      const summary = await store.getClientSummary(tokenCheck.clientCode, {
        stripeConfigured,
        nowDate: new Date(nowMs)
      });
      return sendJson(res, 200, summary);
    } catch (err) {
      console.error('[pri-ledger] Errore lettura ledger cliente:', {
        clientCode: tokenCheck.clientCode,
        error: err && err.message
      });
      return sendJson(res, 500, {
        authenticated: true,
        stripeConfigured,
        error: 'Errore nel caricamento del ledger cliente'
      });
    }
  };
}

const handler = createLedgerHandler();
handler.createLedgerHandler = createLedgerHandler;

module.exports = handler;
module.exports.createLedgerHandler = createLedgerHandler;
