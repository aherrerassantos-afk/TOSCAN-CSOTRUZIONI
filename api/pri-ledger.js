'use strict';

const crypto = require('crypto');
const {
  cleanId,
  cleanText,
  verifyClientToken,
  getDefaultLedgerStore
} = require('../lib/pri-stripe-ledger');
const {
  getVerifiedProjectById,
  validateIban,
  maskIban
} = require('../lib/pri-projects');
const {
  sendAdminCashoutEmail,
  sendBoxInvestmentConfirmationEmail
} = require('../lib/pri-box-email');

const SESSION_ID_RE = /^cs_(test_|live_)?[A-Za-z0-9_]{8,120}$/;
const STRIPE_API_TIMEOUT_MS = 8000;
const MAX_POST_BODY_BYTES = 16384; // 16 KiB
const CASHOUT_POPUP_MESSAGE = 'I frutti del tuo investimento sono in cammino!';

const inFlightBoxActions = new Set();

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
    if (!k || map.has(k)) continue;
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

function isLocalHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function isSameOriginPost(req) {
  const origin = getHeaderCaseInsensitive(req.headers, 'origin').trim();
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
  const host = getHeaderCaseInsensitive(req.headers, 'host').trim().toLowerCase();
  if (host) {
    return originUrl.host.toLowerCase() === host;
  }
  return originUrl.hostname === 'toscancostruzioni.it' ||
    originUrl.hostname.endsWith('.toscancostruzioni.it') ||
    originUrl.hostname.endsWith('.vercel.app') ||
    isLocalHostname(originUrl.hostname);
}

async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      const buf = Buffer.from(req.body, 'utf8');
      if (buf.length > MAX_POST_BODY_BYTES) {
        const err = new Error('Payload troppo grande');
        err.statusCode = 413;
        throw err;
      }
      if (!req.body.trim()) {
        const err = new Error('Corpo JSON vuoto');
        err.statusCode = 400;
        throw err;
      }
      let parsed;
      try {
        parsed = JSON.parse(req.body);
      } catch (_) {
        const err = new Error('Corpo JSON non valido');
        err.statusCode = 400;
        throw err;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        const err = new Error('Corpo JSON non valido');
        err.statusCode = 400;
        throw err;
      }
      return parsed;
    }
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      if (Array.isArray(req.body)) {
        const err = new Error('Corpo JSON non valido');
        err.statusCode = 400;
        throw err;
      }
      if (Buffer.byteLength(JSON.stringify(req.body), 'utf8') > MAX_POST_BODY_BYTES) {
        const err = new Error('Payload troppo grande');
        err.statusCode = 413;
        throw err;
      }
      return req.body;
    }
  }

  let rawBuf;
  if (Buffer.isBuffer(req.rawBody)) {
    if (req.rawBody.length > MAX_POST_BODY_BYTES) {
      const err = new Error('Payload troppo grande');
      err.statusCode = 413;
      throw err;
    }
    rawBuf = req.rawBody;
  } else if (typeof req.rawBody === 'string') {
    const buf = Buffer.from(req.rawBody, 'utf8');
    if (buf.length > MAX_POST_BODY_BYTES) {
      const err = new Error('Payload troppo grande');
      err.statusCode = 413;
      throw err;
    }
    rawBuf = buf;
  } else {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_POST_BODY_BYTES) {
        const err = new Error('Payload troppo grande');
        err.statusCode = 413;
        throw err;
      }
      chunks.push(buf);
    }
    rawBuf = Buffer.concat(chunks);
  }

  const text = rawBuf.toString('utf8').trim();
  if (!text) {
    const err = new Error('Corpo JSON mancante');
    err.statusCode = 400;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    const err = new Error('JSON richiesta non valido');
    err.statusCode = 400;
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('Corpo JSON non valido');
    err.statusCode = 400;
    throw err;
  }
  return parsed;
}

function validateAccountHolder(rawHolder) {
  if (typeof rawHolder !== 'string') {
    return { ok: false, error: 'Intestatario conto obbligatorio', value: '' };
  }
  const cleaned = cleanText(rawHolder, 120);
  if (cleaned.length < 2 || /[<>]/.test(cleaned)) {
    return { ok: false, error: 'Intestatario conto non valido', value: '' };
  }
  return { ok: true, value: cleaned };
}

function createLedgerHandler(deps = {}) {
  return async function priLedgerHandler(req, res) {
    const method = String(req.method || '').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return sendJson(res, 405, { error: 'Metodo non consentito' });
    }

    const env = deps.env || process.env;
    const stripeConfigured = Boolean(
      (env.STRIPE_SECRET_KEY || '').trim() &&
      (env.STRIPE_WEBHOOK_SECRET || '').trim()
    );
    const devClientCode = cleanId(env.PRI_DEVELOPER_CLIENT_CODE || 'DEV-ADMIN') || 'DEV-ADMIN';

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
    const nowDate = new Date(nowMs);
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

    if (method === 'POST') {
      if (!isSameOriginPost(req)) {
        return sendJson(res, 403, {
          authenticated: true,
          error: 'Origine richiesta non consentita',
          code: 'FORBIDDEN_ORIGIN'
        });
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, (err && err.statusCode) || 400, {
          authenticated: true,
          error: (err && err.message) || 'Corpo richiesta non valido'
        });
      }

      const bodyClientRaw = body.clientCode || body.client || body.client_code || '';
      if (typeof bodyClientRaw === 'string' && bodyClientRaw.trim()) {
        if (cleanId(bodyClientRaw) !== tokenCheck.clientCode) {
          return sendJson(res, 403, {
            authenticated: true,
            error: 'Accesso cross-cliente non consentito (IDOR bloccato)',
            code: 'FORBIDDEN_CLIENT_SCOPE'
          });
        }
      }

      const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
      const boxId = cleanId(typeof body.boxId === 'string' ? body.boxId : '');
      if (!boxId) {
        return sendJson(res, 400, {
          authenticated: true,
          error: 'boxId obbligatorio',
          code: 'MISSING_BOX_ID'
        });
      }

      const lockKey = `${tokenCheck.clientCode}::${boxId}`;
      if (inFlightBoxActions.has(lockKey)) {
        return sendJson(res, 409, {
          authenticated: true,
          error: 'Operazione già in corso su questa Box',
          code: 'BOX_ACTION_IN_FLIGHT'
        });
      }
      inFlightBoxActions.add(lockKey);

      try {
        if (action === 'reinvest') {
          const targetProjectId = cleanId(typeof body.targetProjectId === 'string' ? body.targetProjectId : '');
          const proj = getVerifiedProjectById(targetProjectId);
          if (!proj) {
            return sendJson(res, 400, {
              authenticated: true,
              error: 'Seleziona il progetto ufficiale Toscan Costruzioni (Villa Greve in Chianti)',
              code: 'INVALID_PROJECT_ID'
            });
          }

          const resReinvest = await store.reinvestBox({
            clientCode: tokenCheck.clientCode,
            boxId,
            targetProjectId: proj.projectId,
            nowDate
          });
          if (!resReinvest || !resReinvest.ok) {
            return sendJson(res, (resReinvest && resReinvest.status) || 409, {
              authenticated: true,
              error: (resReinvest && resReinvest.error) || 'Reinvestimento non consentito',
              code: (resReinvest && resReinvest.code) || 'REINVEST_REJECTED'
            });
          }

          const summary = await store.getClientSummary(tokenCheck.clientCode, {
            stripeConfigured,
            nowDate,
            isAdmin: tokenCheck.clientCode === devClientCode
          });
          return sendJson(res, 200, {
            ok: true,
            action: 'reinvest',
            sourceBoxId: resReinvest.sourceBoxId,
            newBox: resReinvest.newBox,
            summary
          });
        }

        if (action === 'cashout') {
          const holderCheck = validateAccountHolder(body.accountHolder);
          if (!holderCheck.ok) {
            return sendJson(res, 400, {
              authenticated: true,
              error: holderCheck.error,
              code: 'INVALID_ACCOUNT_HOLDER'
            });
          }

          const ibanCheck = validateIban(body.iban);
          if (!ibanCheck.ok) {
            return sendJson(res, 400, {
              authenticated: true,
              error: ibanCheck.error,
              code: 'INVALID_IBAN'
            });
          }

          const claimToken = crypto.randomUUID();
          const claimRes = typeof store.claimBoxForCashout === 'function'
            ? await store.claimBoxForCashout({
                clientCode: tokenCheck.clientCode,
                boxId,
                nowDate,
                claimToken
              })
            : { ok: true, claimToken, box: await store.getClientBox(tokenCheck.clientCode, boxId, nowDate) };

          if (!claimRes || !claimRes.ok) {
            const cStatus = (claimRes && claimRes.status) || 409;
            const cCode = (claimRes && claimRes.code) || 'BOX_CONFLICT';
            const extra = claimRes && claimRes.box && claimRes.box.reopenAt ? { reopenAt: claimRes.box.reopenAt } : {};
            return sendJson(res, cStatus, Object.assign({
              authenticated: true,
              error: (claimRes && claimRes.error) || 'Box non disponibile per incasso',
              code: cCode
            }, extra));
          }

          const currentBox = claimRes.box;
          const releaseClaim = async () => {
            if (typeof store.releaseBoxCashoutClaim === 'function') {
              await store.releaseBoxCashoutClaim({
                clientCode: tokenCheck.clientCode,
                boxId,
                claimToken: claimRes.claimToken || claimToken
              }).catch((relErr) => {
                console.error('[pri-ledger] Errore rilascio lock cashout:', relErr && relErr.message);
              });
            }
          };

          const currentSummary = await store.getClientSummary(tokenCheck.clientCode, {
            stripeConfigured,
            nowDate,
            isAdmin: tokenCheck.clientCode === devClientCode
          }).catch(async (err) => {
            await releaseClaim();
            throw err;
          });
          const project = getVerifiedProjectById(currentBox.projectId);
          const emailSender = typeof deps.sendCashoutEmail === 'function'
            ? deps.sendCashoutEmail
            : sendAdminCashoutEmail;

          let mailResult;
          try {
            mailResult = await emailSender({
              box: currentBox,
              project,
              clientCode: tokenCheck.clientCode,
              clientName: currentSummary.clientName || tokenCheck.clientCode,
              accountHolder: holderCheck.value,
              iban: ibanCheck.iban,
              requestedAtIso: nowDate.toISOString()
            }, {
              env,
              fetchImpl: deps.fetchImpl || globalThis.fetch
            });
          } catch (mailErr) {
            await releaseClaim();
            throw mailErr;
          }

          if (!mailResult || !mailResult.ok) {
            await releaseClaim();
            return sendJson(res, (mailResult && mailResult.status) || 502, {
              authenticated: true,
              error: (mailResult && mailResult.error) || 'Invio notifica amministrativa fallito',
              code: (mailResult && mailResult.code) || 'EMAIL_DELIVERY_FAILED'
            });
          }

          const resCashout = await store.markBoxCashedOutRequested({
            clientCode: tokenCheck.clientCode,
            boxId,
            accountHolder: holderCheck.value,
            ibanMasked: maskIban(ibanCheck.iban),
            cashoutEmailId: mailResult.emailId || '',
            nowDate,
            claimToken: claimRes.claimToken || claimToken,
            expectedCapitalCents: currentBox.capitalCents
          });

          if (!resCashout || !resCashout.ok) {
            return sendJson(res, (resCashout && resCashout.status) || 500, {
              authenticated: true,
              error: (resCashout && resCashout.error) || 'Errore aggiornamento stato Box dopo notifica',
              code: (resCashout && resCashout.code) || 'BOX_STATE_UPDATE_FAILED'
            });
          }

          let summary = null;
          try {
            summary = await store.getClientSummary(tokenCheck.clientCode, {
              stripeConfigured,
              nowDate,
              isAdmin: tokenCheck.clientCode === devClientCode
            });
          } catch (sumErr) {
            console.error('[pri-ledger] Errore rilettura summary post-cashout:', sumErr && sumErr.message);
          }
          return sendJson(res, 200, {
            ok: true,
            action: 'cashout',
            message: CASHOUT_POPUP_MESSAGE,
            emailId: mailResult.emailId || '',
            box: resCashout.box,
            summary
          });
        }

        return sendJson(res, 400, {
          authenticated: true,
          error: 'Azione Box non supportata',
          code: 'UNSUPPORTED_BOX_ACTION'
        });
      } catch (err) {
        console.error('[pri-ledger] Errore azione Box:', {
          clientCode: tokenCheck.clientCode,
          boxId,
          error: err && err.message
        });
        return sendJson(res, (err && err.statusCode) || 500, {
          authenticated: true,
          error: 'Errore interno durante l’operazione sulla Box'
        });
      } finally {
        inFlightBoxActions.delete(lockKey);
      }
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
        sessionMeta.investorId ||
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
          if (!applyRes.duplicate && !applyRes.ignored && sessionMeta.boxType === 'box_investimento' && (env.RESEND_API_KEY || '').trim()) {
            const confirmKeys = [
              applyRes.txKey || '',
              sessionObj.payment_intent ? `pi:${sessionObj.payment_intent}` : '',
              (sessionObj.id || sessionId) ? `cs:${sessionObj.id || sessionId}` : '',
              sessionObj.payment_intent || '',
              sessionObj.id || sessionId
            ].filter(Boolean);
            let claimed = true;
            if (typeof store.claimConfirmationEmail === 'function' && confirmKeys.length > 0) {
              const claimMail = await store.claimConfirmationEmail(confirmKeys, nowDate.toISOString());
              claimed = Boolean(claimMail && claimMail.claimed);
            }
            if (claimed) {
              try {
                const prof = typeof store.getInvestorProfile === 'function'
                  ? await store.getInvestorProfile(tokenCheck.clientCode)
                  : null;
                const mailRes = await sendBoxInvestmentConfirmationEmail({
                  clientCode: tokenCheck.clientCode,
                  clientName: (prof && prof.clientName) || sessionMeta.client_name || tokenCheck.clientCode,
                  investorEmail: (sessionObj.customer_details && sessionObj.customer_details.email) || sessionObj.customer_email || (prof && prof.email) || '',
                  projectName: sessionMeta.projectName || sessionMeta.project_name || 'Toscan Costruzioni',
                  amountCents: Number(sessionObj.amount_total || 0),
                  sessionId: sessionObj.id || sessionId,
                  paidAtIso: new Date((sessionObj.created ? Number(sessionObj.created) * 1000 : nowMs)).toISOString()
                }, { env, fetchImpl });
                if (!mailRes || !mailRes.ok) {
                  console.error('[pri-ledger] Invio email conferma versamento non riuscito:', (mailRes && mailRes.error) || 'unknown');
                  if (typeof store.releaseConfirmationEmail === 'function') {
                    await store.releaseConfirmationEmail(confirmKeys).catch(relErr => {
                      console.error('[pri-ledger] Errore rilascio claim email:', relErr && relErr.message);
                    });
                  }
                }
              } catch (mailErr) {
                console.error('[pri-ledger] Eccezione email conferma versamento:', mailErr && mailErr.message);
                if (typeof store.releaseConfirmationEmail === 'function') {
                  await store.releaseConfirmationEmail(confirmKeys).catch(relErr => {
                    console.error('[pri-ledger] Errore rilascio claim email:', relErr && relErr.message);
                  });
                }
              }
            }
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
        nowDate,
        isAdmin: tokenCheck.clientCode === devClientCode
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
module.exports.CASHOUT_POPUP_MESSAGE = CASHOUT_POPUP_MESSAGE;
