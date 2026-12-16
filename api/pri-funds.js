'use strict';

const {
  cleanId,
  cleanText,
  verifyClientToken,
  getDefaultLedgerStore
} = require('../lib/pri-stripe-ledger');
const {
  getVerifiedProjectById
} = require('../lib/pri-projects');
const {
  CONTRACT_VERSION,
  validateContractAcceptanceInput,
  buildCanonicalContractText,
  computeContractSha256,
  buildSignedContractPdfBuffer
} = require('../lib/pri-investor-contract');
const {
  sendInvestorContractCopyEmail,
  sendBankTransferCoordsRequestEmail
} = require('../lib/pri-box-email');
const {
  sendJson,
  extractClientToken,
  extractClientIp,
  resolveRequestOrigin,
  isSameOriginPost,
  readJsonBody
} = require('../lib/pri-http');

const STRIPE_API_BASE = 'https://api.stripe.com/v1';
const STRIPE_API_TIMEOUT_MS = 9000;
const SESSION_ID_RE = /^cs_(test_|live_)?[A-Za-z0-9_]{8,120}$/;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_MUTATIONS = 20;
const mutationRateMap = new Map();

function checkInvestorMutationRateLimit(clientCode, nowMs) {
  if (mutationRateMap.size > 500) {
    for (const [k, v] of mutationRateMap.entries()) {
      if ((nowMs - v.windowStart) >= RATE_WINDOW_MS) mutationRateMap.delete(k);
    }
  }
  const key = cleanId(clientCode) || 'anon';
  const cur = mutationRateMap.get(key);
  if (!cur || (nowMs - cur.windowStart) >= RATE_WINDOW_MS) {
    mutationRateMap.set(key, { windowStart: nowMs, count: 1 });
    return { allowed: true };
  }
  if (cur.count >= RATE_MAX_MUTATIONS) {
    return { allowed: false, retryAfterSec: Math.ceil((RATE_WINDOW_MS - (nowMs - cur.windowStart)) / 1000) };
  }
  cur.count += 1;
  return { allowed: true };
}

async function callStripeForm(path, method, params, stripeSecretKey, fetchImpl = globalThis.fetch, extraHeaders = {}) {
  const url = `${STRIPE_API_BASE}${path}`;
  const headers = Object.assign({
    Authorization: `Bearer ${stripeSecretKey}`
  }, extraHeaders || {});
  const opts = {
    method,
    headers,
    signal: AbortSignal.timeout(STRIPE_API_TIMEOUT_MS)
  };
  if (method !== 'GET' && params) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        body.append(k, String(v));
      }
    }
    opts.body = body.toString();
  }
  const res = await fetchImpl(url, opts);
  const txt = await res.text().catch(() => '');
  let parsed = null;
  let jsonInvalid = false;
  try {
    parsed = txt ? JSON.parse(txt) : null;
  } catch (_) {
    jsonInvalid = true;
  }
  if (!res || !res.ok) {
    const errMsg = (parsed && parsed.error && parsed.error.message) || `Stripe HTTP ${res && res.status}`;
    const err = new Error(errMsg);
    err.statusCode = res && res.status === 404 ? 404 : 502;
    err.code = 'STRIPE_UPSTREAM_ERROR';
    throw err;
  }
  if (jsonInvalid || !parsed || typeof parsed !== 'object') {
    const err = new Error('Risposta Stripe non valida (JSON mancante o malformato)');
    err.statusCode = 502;
    err.code = 'STRIPE_INVALID_RESPONSE';
    throw err;
  }
  return parsed;
}

async function ensureStripeCustomer({
  store,
  clientCode,
  profile,
  stripeSecretKey,
  fetchImpl
}) {
  if (profile && profile.stripeCustomerId) {
    return profile.stripeCustomerId;
  }
  const customer = await callStripeForm('/customers', 'POST', {
    name: (profile && (profile.clientName || (profile.contract && profile.contract.acceptedByName))) || clientCode,
    email: (profile && (profile.email || (profile.contract && profile.contract.acceptedByEmail))) || undefined,
    'metadata[investorId]': clientCode,
    'metadata[client_code]': clientCode
  }, stripeSecretKey, fetchImpl, {
    'Idempotency-Key': `toscan-pri-customer-${clientCode}`
  });
  if (!customer || !customer.id) {
    const err = new Error('Impossibile creare il profilo cliente su Stripe');
    err.statusCode = 502;
    throw err;
  }
  await store.updateInvestorStripe(clientCode, { stripeCustomerId: customer.id });
  return customer.id;
}

function summarizePaymentMethod(pm) {
  if (!pm || typeof pm !== 'object') return null;
  const type = cleanText(String(pm.type || ''), 40);
  let brand = type;
  let last4 = '';
  let expMonth = null;
  let expYear = null;
  if (pm.card && typeof pm.card === 'object') {
    brand = cleanText(String(pm.card.brand || 'Carta').toUpperCase(), 40);
    last4 = cleanText(String(pm.card.last4 || ''), 12);
    expMonth = Number.isFinite(Number(pm.card.exp_month)) ? Number(pm.card.exp_month) : null;
    expYear = Number.isFinite(Number(pm.card.exp_year)) ? Number(pm.card.exp_year) : null;
  } else if (pm.sepa_debit && typeof pm.sepa_debit === 'object') {
    brand = 'SEPA';
    last4 = cleanText(String(pm.sepa_debit.last4 || ''), 12);
  } else if (pm.link) {
    brand = 'Link';
  }
  return {
    id: cleanId(String(pm.id || '')),
    type,
    brand,
    last4,
    expMonth,
    expYear
  };
}

function createPriFundsHandler(deps = {}) {
  return async function priFundsHandler(req, res) {
    const method = String(req.method || '').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return sendJson(res, 405, { error: 'Metodo non consentito' });
    }

    const env = deps.env || process.env;
    const fetchImpl = deps.fetchImpl || globalThis.fetch;
    const stripeConfigured = Boolean(
      (env.STRIPE_SECRET_KEY || '').trim() &&
      (env.STRIPE_WEBHOOK_SECRET || '').trim()
    );
    const devClientCode = cleanId(env.PRI_DEVELOPER_CLIENT_CODE || 'DEV-ADMIN') || 'DEV-ADMIN';

    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/api/pri-funds', 'https://toscancostruzioni.it');
    } catch (_) {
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
        error: tokenCheck.error,
        code: tokenCheck.code
      });
    }

    const clientCode = tokenCheck.clientCode;
    const isAdmin = clientCode === devClientCode;

    let store;
    try {
      store = deps.store || getDefaultLedgerStore(env);
    } catch (err) {
      console.error('[pri-funds] Store non disponibile:', err && err.message);
      return sendJson(res, (err && err.statusCode) || 503, {
        authenticated: true,
        error: 'Archivio ledger non disponibile'
      });
    }

    try {
      if (method === 'GET') {
        const action = (reqUrl.searchParams.get('action') || '').trim().toLowerCase();
        if (action === 'contract_pdf') {
          const profile = await store.getInvestorProfile(clientCode);
          if (!profile.contract || !profile.contract.acceptedAt) {
            return sendJson(res, 404, {
              authenticated: true,
              error: 'Contratto di Investimento non ancora sottoscritto.',
              code: 'CONTRACT_NOT_FOUND'
            });
          }
          const pdfBuf = buildSignedContractPdfBuffer(profile.contract);
          const safeCode = clientCode.replace(/[^A-Za-z0-9._-]/g, '_');
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', `attachment; filename="Contratto-BLUEARROYO-${safeCode}.pdf"`);
          res.setHeader('Content-Length', String(pdfBuf.length));
          res.setHeader('Cache-Control', 'private, no-store');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('X-Robots-Tag', 'noindex, nofollow');
          res.end(pdfBuf);
          return;
        }

        const summary = await store.getClientSummary(clientCode, { stripeConfigured, nowDate, isAdmin });
        return sendJson(res, 200, {
          ok: true,
          investorProfile: summary.investorProfile,
          verifiedProjects: summary.verifiedProjects
        });
      }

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
          error: (err && err.message) || 'Corpo JSON non valido'
        });
      }

      const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';

      if (
        action === 'accept_contract' ||
        action === 'bank_transfer_request' ||
        action === 'create_checkout' ||
        action === 'setup_payment_method' ||
        action === 'payment_portal' ||
        action === 'confirm_setup_session'
      ) {
        const rate = checkInvestorMutationRateLimit(clientCode, nowMs);
        if (!rate.allowed) {
          res.setHeader('Retry-After', String(rate.retryAfterSec || 60));
          return sendJson(res, 429, {
            authenticated: true,
            error: 'Troppe richieste ravvicinate. Attendi qualche secondo e riprova.',
            code: 'RATE_LIMITED'
          });
        }
      }

      if (action === 'accept_contract') {
        const existingProfile = await store.getInvestorProfile(clientCode);
        if (existingProfile && existingProfile.contract && existingProfile.contract.acceptedAt) {
          return sendJson(res, 409, {
            authenticated: true,
            error: 'Contratto di Investimento BLUEARROYO S.R.L. già sottoscritto e archiviato.',
            code: 'CONTRACT_ALREADY_ACCEPTED',
            contract: existingProfile.contract
          });
        }

        const check = validateContractAcceptanceInput(body);
        if (!check.ok) {
          return sendJson(res, 400, {
            authenticated: true,
            error: check.error,
            code: check.code
          });
        }
        const acceptedAtIso = nowDate.toISOString();
        const acceptedIp = extractClientIp(req);
        const canonicalText = buildCanonicalContractText({
          clientCode,
          acceptedByName: check.acceptedByName,
          acceptedByEmail: check.acceptedByEmail,
          acceptedAtIso,
          acceptedIp
        });
        const contractHash = computeContractSha256(canonicalText);
        const savedContract = await store.acceptInvestorContract(clientCode, {
          contractVersion: CONTRACT_VERSION,
          acceptedAt: acceptedAtIso,
          acceptedIp,
          contractHash,
          acceptedByName: check.acceptedByName,
          acceptedByEmail: check.acceptedByEmail
        });

        const pdfBuffer = buildSignedContractPdfBuffer(savedContract);
        const contractEmailSender = typeof deps.sendContractEmail === 'function'
          ? deps.sendContractEmail
          : sendInvestorContractCopyEmail;

        let mailResult = { ok: false, error: '' };
        try {
          mailResult = await contractEmailSender(savedContract, pdfBuffer, { env, fetchImpl });
          if (!mailResult || !mailResult.ok) {
            console.error('[pri-funds] Invio email copia contratto non riuscito:', (mailResult && mailResult.error) || 'unknown');
          }
        } catch (err) {
          console.error('[pri-funds] Eccezione invio email copia contratto:', err && err.message);
          mailResult = { ok: false, error: (err && err.message) || 'Errore invio email copia contratto' };
        }

        const summary = await store.getClientSummary(clientCode, { stripeConfigured, nowDate, isAdmin });
        return sendJson(res, 200, {
          ok: true,
          action: 'accept_contract',
          contract: savedContract,
          emailSent: Boolean(mailResult && mailResult.ok),
          emailId: (mailResult && mailResult.emailId) || '',
          emailError: (mailResult && !mailResult.ok) ? (mailResult.error || 'Email non inviata') : '',
          summary
        });
      }

      if (action === 'admin_update_project') {
        if (!isAdmin) {
          return sendJson(res, 403, {
            authenticated: true,
            error: 'Operazione riservata all’amministratore Toscan Costruzioni.',
            code: 'FORBIDDEN_ADMIN_ONLY'
          });
        }
        const resUpdate = await store.updateProjectFundingConfig(body.projectId, {
          fundingCapEur: body.fundingCapEur,
          manualSoldOut: body.manualSoldOut
        });
        if (!resUpdate || !resUpdate.ok) {
          return sendJson(res, (resUpdate && resUpdate.status) || 400, {
            authenticated: true,
            error: (resUpdate && resUpdate.error) || 'Aggiornamento progetto non riuscito',
            code: (resUpdate && resUpdate.code) || 'PROJECT_UPDATE_FAILED'
          });
        }
        const summary = await store.getClientSummary(clientCode, { stripeConfigured, nowDate, isAdmin });
        return sendJson(res, 200, {
          ok: true,
          action: 'admin_update_project',
          project: resUpdate.project,
          projects: resUpdate.projects,
          summary
        });
      }

      const stripeSecretKey = (env.STRIPE_SECRET_KEY || '').trim();
      const origin = resolveRequestOrigin(req);

      if (action === 'confirm_setup_session') {
        const setupSessionId = typeof body.setupSessionId === 'string' ? body.setupSessionId.trim() : '';
        if (!SESSION_ID_RE.test(setupSessionId)) {
          return sendJson(res, 400, { authenticated: true, error: 'setupSessionId non valido', code: 'INVALID_SESSION_ID' });
        }
        if (!stripeSecretKey) {
          return sendJson(res, 503, { authenticated: true, error: 'STRIPE_SECRET_KEY non configurata', code: 'STRIPE_NOT_CONFIGURED' });
        }
        const sessionObj = await callStripeForm(
          `/checkout/sessions/${encodeURIComponent(setupSessionId)}?expand[]=setup_intent.payment_method`,
          'GET',
          null,
          stripeSecretKey,
          fetchImpl
        );
        const meta = (sessionObj && sessionObj.metadata && typeof sessionObj.metadata === 'object')
          ? sessionObj.metadata
          : {};
        const sessionClient = cleanId(meta.investorId || meta.client_code || sessionObj.client_reference_id || '');
        if (!sessionClient || sessionClient !== clientCode) {
          return sendJson(res, 403, {
            authenticated: true,
            error: 'Sessione setup appartenente a un altro investitore',
            code: 'FORBIDDEN_SESSION_SCOPE'
          });
        }
        if (sessionObj.mode !== 'setup') {
          return sendJson(res, 400, {
            authenticated: true,
            error: 'La sessione indicata non è una sessione di collegamento metodo pagamento.',
            code: 'INVALID_SETUP_SESSION_MODE'
          });
        }
        const setupIntent = sessionObj.setup_intent && typeof sessionObj.setup_intent === 'object'
          ? sessionObj.setup_intent
          : null;
        const isComplete = Boolean(
          sessionObj.status === 'complete' &&
          setupIntent &&
          setupIntent.status === 'succeeded'
        );
        const pmSummary = isComplete && setupIntent.payment_method
          ? summarizePaymentMethod(setupIntent.payment_method)
          : null;
        const custId = typeof sessionObj.customer === 'string'
          ? sessionObj.customer
          : (sessionObj.customer && sessionObj.customer.id) || '';

        if (isComplete && pmSummary && pmSummary.id) {
          if (custId) {
            await callStripeForm(`/customers/${encodeURIComponent(custId)}`, 'POST', {
              'invoice_settings[default_payment_method]': pmSummary.id
            }, stripeSecretKey, fetchImpl);
          }
          await store.updateInvestorStripe(clientCode, {
            stripeCustomerId: custId,
            defaultPaymentMethod: pmSummary
          });
        }
        const summary = await store.getClientSummary(clientCode, { stripeConfigured, nowDate, isAdmin });
        return sendJson(res, 200, {
          ok: true,
          action: 'confirm_setup_session',
          completed: Boolean(isComplete && pmSummary),
          defaultPaymentMethod: pmSummary,
          summary
        });
      }

      if (action === 'setup_payment_method') {
        if (!stripeSecretKey) {
          return sendJson(res, 503, {
            authenticated: true,
            error: 'STRIPE_SECRET_KEY non configurata',
            code: 'STRIPE_NOT_CONFIGURED'
          });
        }
        const profile = await store.getInvestorProfile(clientCode);
        const stripeCustomerId = await ensureStripeCustomer({
          store,
          clientCode,
          profile,
          stripeSecretKey,
          fetchImpl
        });
        // Nessun payment_method_types forzato: Stripe abilita dinamicamente tutti i metodi EUR (Carta, SEPA, Link, ecc.)
        const session = await callStripeForm('/checkout/sessions', 'POST', {
          mode: 'setup',
          currency: 'eur',
          customer: stripeCustomerId,
          client_reference_id: clientCode,
          locale: 'it',
          'metadata[investorId]': clientCode,
          'metadata[client_code]': clientCode,
          'metadata[purpose]': 'default_payment_method',
          success_url: `${origin}/stato-cantiere?setup_session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${origin}/stato-cantiere?setup_cancel=1`
        }, stripeSecretKey, fetchImpl);
        if (!session || typeof session.url !== 'string' || !session.url) {
          const urlErr = new Error('URL sessione Stripe mancante nella risposta');
          urlErr.statusCode = 502;
          urlErr.code = 'STRIPE_MISSING_URL';
          throw urlErr;
        }

        return sendJson(res, 200, {
          ok: true,
          action: 'setup_payment_method',
          url: session.url,
          sessionId: session.id,
          stripeCustomerId
        });
      }

      if (action === 'payment_portal') {
        if (!stripeSecretKey) {
          return sendJson(res, 503, {
            authenticated: true,
            error: 'STRIPE_SECRET_KEY non configurata',
            code: 'STRIPE_NOT_CONFIGURED'
          });
        }
        const profile = await store.getInvestorProfile(clientCode);
        const stripeCustomerId = await ensureStripeCustomer({
          store,
          clientCode,
          profile,
          stripeSecretKey,
          fetchImpl
        });
        const portal = await callStripeForm('/billing_portal/sessions', 'POST', {
          customer: stripeCustomerId,
          return_url: `${origin}/stato-cantiere`
        }, stripeSecretKey, fetchImpl);
        if (!portal || typeof portal.url !== 'string' || !portal.url) {
          const urlErr = new Error('URL portale Stripe mancante nella risposta');
          urlErr.statusCode = 502;
          urlErr.code = 'STRIPE_MISSING_URL';
          throw urlErr;
        }
        return sendJson(res, 200, {
          ok: true,
          action: 'payment_portal',
          url: portal.url
        });
      }

      if (action === 'create_checkout' || action === 'bank_transfer_request') {
        const profile = await store.getInvestorProfile(clientCode);
        if (!profile.contract || !profile.contract.acceptedAt) {
          return sendJson(res, 400, {
            authenticated: true,
            error: 'Accettazione del Contratto di Investimento BLUEARROYO S.R.L. obbligatoria al 1° investimento.',
            code: 'CONTRACT_REQUIRED'
          });
        }

        const proj = getVerifiedProjectById(typeof body.projectId === 'string' ? body.projectId : '');
        if (!proj) {
          return sendJson(res, 400, {
            authenticated: true,
            error: 'Seleziona il progetto ufficiale Toscan Costruzioni (Villa Greve in Chianti).',
            code: 'INVALID_PROJECT_ID'
          });
        }

        const rawAmount = body.amountEur !== undefined ? body.amountEur : body.amount;
        if (typeof rawAmount === 'boolean' || rawAmount === null || rawAmount === '') {
          return sendJson(res, 400, {
            authenticated: true,
            error: 'Inserisci un importo valido in EUR (tra 1 e 999.999 EUR).',
            code: 'INVALID_AMOUNT'
          });
        }
        const amountNum = Number(rawAmount);
        if (!Number.isFinite(amountNum) || amountNum < 1 || amountNum > 999999) {
          return sendJson(res, 400, {
            authenticated: true,
            error: 'Inserisci un importo valido in EUR (tra 1 e 999.999 EUR).',
            code: 'INVALID_AMOUNT'
          });
        }
        const amountCents = Math.round(amountNum * 100);
        const cleanAmountEur = Math.round((amountCents / 100) * 100) / 100;

        const fundingStates = await store.getProjectFundingStates(nowDate);
        const projState = fundingStates.find(p => p.projectId === proj.projectId);
        if (projState && projState.isSoldOut) {
          return sendJson(res, 409, {
            authenticated: true,
            error: `Il progetto ${proj.name} risulta SOLD OUT al momento.`,
            code: 'PROJECT_SOLD_OUT'
          });
        }
        if (projState && projState.fundingCapEur !== null && projState.fundingCapEur > 0) {
          const capCents = Math.round(projState.fundingCapEur * 100);
          const raisedCents = Number(projState.raisedCents || 0);
          const remainingCents = Math.max(0, capCents - raisedCents);
          const remainingEur = Math.round((remainingCents / 100) * 100) / 100;
          if ((raisedCents + amountCents) > capCents) {
            return sendJson(res, 409, {
              authenticated: true,
              error: `L’importo supera la capienza residua di ${proj.name} (${remainingEur.toLocaleString('it-IT')} EUR disponibili sul tetto progetto).`,
              code: 'PROJECT_CAP_EXCEEDED',
              remainingEur
            });
          }
        }

        if (action === 'bank_transfer_request') {
          const bankEmailSender = typeof deps.sendBankTransferEmail === 'function'
            ? deps.sendBankTransferEmail
            : sendBankTransferCoordsRequestEmail;
          const mailRes = await bankEmailSender({
            clientCode,
            clientName: profile.clientName || (profile.contract && profile.contract.acceptedByName) || clientCode,
            investorEmail: profile.email || (profile.contract && profile.contract.acceptedByEmail) || '',
            project: proj,
            amountEur: cleanAmountEur,
            contract: profile.contract,
            requestedAtIso: nowDate.toISOString()
          }, { env, fetchImpl });

          if (!mailRes || !mailRes.ok) {
            return sendJson(res, (mailRes && mailRes.status) || 502, {
              authenticated: true,
              error: (mailRes && mailRes.error) || 'Invio richiesta coordinate IBAN fallito',
              code: (mailRes && mailRes.code) || 'EMAIL_DELIVERY_FAILED'
            });
          }
          return sendJson(res, 200, {
            ok: true,
            action: 'bank_transfer_request',
            message: 'Richiesta coordinate IBAN ufficiali inviata via email a BLUEARROYO S.R.L. Riceverai gli estremi tracciabili per il bonifico.',
            emailId: mailRes.emailId || ''
          });
        }

        if (!stripeSecretKey) {
          return sendJson(res, 503, {
            authenticated: true,
            error: 'STRIPE_SECRET_KEY non configurata',
            code: 'STRIPE_NOT_CONFIGURED'
          });
        }

        const stripeCustomerId = await ensureStripeCustomer({
          store,
          clientCode,
          profile,
          stripeSecretKey,
          fetchImpl
        });

        // Omettiamo payment_method_types per abilitare dinamicamente Apple Pay, Google Pay, Link, Carta, SEPA e tutti i metodi EUR attivi su Stripe
        const checkoutParams = {
          mode: 'payment',
          customer: stripeCustomerId,
          'customer_update[address]': 'auto',
          'customer_update[name]': 'auto',
          client_reference_id: clientCode,
          locale: 'it',
          'line_items[0][quantity]': '1',
          'line_items[0][price_data][currency]': 'eur',
          'line_items[0][price_data][unit_amount]': String(amountCents),
          'line_items[0][price_data][product_data][name]': `Box Investimento Toscan Costruzioni · ${proj.name}`,
          'line_items[0][price_data][product_data][description]': `Ciclo +12 mesi · ${proj.roiLabel} · ${proj.location}`,
          'metadata[investorId]': clientCode,
          'metadata[client_code]': clientCode,
          'metadata[projectId]': proj.projectId,
          'metadata[project_id]': proj.projectId,
          'metadata[projectName]': proj.name,
          'metadata[project_name]': proj.name,
          'metadata[boxType]': 'box_investimento',
          'metadata[contractVersion]': profile.contract.contractVersion || CONTRACT_VERSION,
          'metadata[contractAcceptedAt]': profile.contract.acceptedAt,
          'metadata[contractHash]': profile.contract.contractHash || '',
          'payment_intent_data[metadata][investorId]': clientCode,
          'payment_intent_data[metadata][client_code]': clientCode,
          'payment_intent_data[metadata][projectId]': proj.projectId,
          'payment_intent_data[metadata][project_id]': proj.projectId,
          'payment_intent_data[metadata][project_name]': proj.name,
          'payment_intent_data[metadata][boxType]': 'box_investimento',
          'payment_intent_data[metadata][contractVersion]': profile.contract.contractVersion || CONTRACT_VERSION,
          'payment_intent_data[metadata][contractAcceptedAt]': profile.contract.acceptedAt,
          success_url: `${origin}/stato-cantiere?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${origin}/stato-cantiere?checkout_cancel=1`
        };

        const session = await callStripeForm('/checkout/sessions', 'POST', checkoutParams, stripeSecretKey, fetchImpl);
        if (!session || typeof session.url !== 'string' || !session.url) {
          const urlErr = new Error('URL checkout Stripe mancante nella risposta');
          urlErr.statusCode = 502;
          urlErr.code = 'STRIPE_MISSING_URL';
          throw urlErr;
        }
        return sendJson(res, 200, {
          ok: true,
          action: 'create_checkout',
          url: session.url,
          sessionId: session.id,
          stripeCustomerId
        });
      }

      return sendJson(res, 400, {
        authenticated: true,
        error: 'Azione non supportata',
        code: 'UNSUPPORTED_ACTION'
      });
    } catch (err) {
      console.error('[pri-funds] Errore operazione:', err && err.message);
      const isTimeout = Boolean(err && (err.name === 'AbortError' || err.name === 'TimeoutError'));
      const status = isTimeout
        ? 504
        : ((err && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 600) ? err.statusCode : 500);
      const clientMessage = status < 500 && err && err.message
        ? err.message
        : (isTimeout ? 'Timeout comunicazione con il servizio pagamenti' : 'Errore interno servizio fondi');
      return sendJson(res, status, {
        authenticated: true,
        error: clientMessage,
        code: isTimeout ? 'UPSTREAM_TIMEOUT' : ((err && err.code) || 'INTERNAL_ERROR')
      });
    }
  };
}

const handler = createPriFundsHandler();
handler.createPriFundsHandler = createPriFundsHandler;

module.exports = handler;
module.exports.createPriFundsHandler = createPriFundsHandler;
