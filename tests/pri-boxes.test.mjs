import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const projectsLib = require('../lib/pri-projects.js');
const ledgerLib = require('../lib/pri-stripe-ledger.js');
const boxEmailLib = require('../lib/pri-box-email.js');
const { createLedgerHandler, CASHOUT_POPUP_MESSAGE } = require('../api/pri-ledger.js');
const { createWebhookHandler } = require('../api/stripe-webhook.js');

const WEBHOOK_SECRET = 'whsec_test_boxes_2026';
const TOKEN_SECRET = 'pri_boxes_token_secret_2026';

function makeValidTestIban() {
  return ['IT', '60', 'X', '05428', '11101', '000000123456'].join('');
}

function makeInvalidTestIban() {
  return ['IT', '00', 'X', '05428', '11101', '000000123456'].join('');
}

function makeReq({ method = 'POST', url = '/api/pri-ledger', headers = {}, bodyObj = null }) {
  const raw = bodyObj ? JSON.stringify(bodyObj) : '';
  const stream = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  return stream;
}

function makeRes() {
  const headers = new Map();
  let bodyStr = '';
  return {
    statusCode: 200,
    setHeader(k, v) { headers.set(String(k).toLowerCase(), v); },
    getHeader(k) { return headers.get(String(k).toLowerCase()); },
    end(chunk) { if (chunk) bodyStr += String(chunk); },
    json() { return JSON.parse(bodyStr || '{}'); }
  };
}

function buildStripeSig(rawBody, secret, timestampSec) {
  const sig = crypto.createHmac('sha256', secret).update(`${timestampSec}.${rawBody}`, 'utf8').digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

test('Catalogo esclusivo: 1 progetto veridico da PDF (Villa Greve in Chianti) e ROI 15% - 20%', () => {
  const projs = projectsLib.getVerifiedProjects();
  assert.equal(projs.length, 1);
  assert.deepEqual(
    projs.map(p => p.name),
    ['Villa Greve in Chianti']
  );
  for (const p of projs) {
    assert.equal(p.roiMinPct, 15);
    assert.equal(p.roiMaxPct, 20);
    assert.equal(p.roiLabel, '15% – 20% ROI annuale');
  }
  assert.equal(projectsLib.getVerifiedProjectById('via-della-billona-lucca'), null);
  assert.equal(projectsLib.getVerifiedProjectById('hotel-boutique-firenze'), null);
  assert.equal(projectsLib.getVerifiedProjectById('villa-claudia'), null);
  assert.equal(projectsLib.getVerifiedProjectById('santa-croce'), null);
});

test('Calcolo esatto +12 mesi e validazione IBAN MOD-97', () => {
  assert.equal(
    projectsLib.addTwelveMonthsIso('2026-01-13T10:15:00.000Z'),
    '2027-01-13T10:15:00.000Z'
  );
  assert.equal(
    projectsLib.addTwelveMonthsIso('2024-02-29T12:00:00.000Z'),
    '2025-02-28T12:00:00.000Z'
  );
  assert.equal(
    projectsLib.addTwelveMonthsIso('2026-03-31T08:30:00.000Z'),
    '2027-03-31T08:30:00.000Z'
  );

  const okIban = projectsLib.validateIban(makeValidTestIban());
  assert.equal(okIban.ok, true);
  assert.equal(okIban.country, 'IT');

  const badCheck = projectsLib.validateIban(makeInvalidTestIban());
  assert.equal(badCheck.ok, false);

  const badLen = projectsLib.validateIban('IT60X05428');
  assert.equal(badLen.ok, false);
});

test('Box Investimento: 1 Box = 1 bonifico, maturazione, Reinvesti nel progetto ufficiale, Incassa con email completa admin, anti-IDOR, fail-closed e anti doppio-incasso', async () => {
  const closedMs = Date.UTC(2025, 0, 13, 10, 0, 0); // 13 gennaio 2025
  const beforeReopenMs = Date.UTC(2026, 0, 12, 23, 59, 0); // 12 gennaio 2026 (ancora MATURING)
  const afterReopenMs = Date.UTC(2026, 0, 13, 10, 0, 1); // 13 gennaio 2026 (+12 mesi -> REOPENED)

  let currentNowMs = beforeReopenMs;
  const store = ledgerLib.createMemoryLedgerStore();

  await store.upsertClient('CLI-A', { clientName: 'Elena Bianchi' });
  await store.upsertClient('CLI-B', { clientName: 'Altro Cliente' });

  // Arrivo versamento via webhook -> crea automaticamente 1 Box Investimento per 1 bonifico
  const wh = createWebhookHandler({
    store,
    env: { STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET },
    nowSeconds: () => Math.floor(closedMs / 1000)
  });

  const payEvt = JSON.stringify({
    id: 'evt_box_1',
    type: 'payment_intent.succeeded',
    created: Math.floor(closedMs / 1000),
    data: {
      object: {
        id: 'pi_bonifico_001',
        amount_received: 2000000, // 20.000,00 EUR
        currency: 'eur',
        metadata: {
          client_code: 'CLI-A',
          project_id: 'villa-greve-chianti',
          roi_annual_percent: '18',
          payment_trace: 'CRO-88441122'
        }
      }
    }
  });
  const whReqSigned = makeReq({
    method: 'POST',
    url: '/api/stripe-webhook',
    headers: { 'stripe-signature': buildStripeSig(payEvt, WEBHOOK_SECRET, Math.floor(closedMs / 1000)) }
  });
  whReqSigned.rawBody = payEvt;
  const whResSigned = makeRes();
  await wh(whReqSigned, whResSigned);
  assert.equal(whResSigned.statusCode, 200);

  // Aggiungiamo una seconda Box su CLI-A per testare separatamente Reinvesti e Incassa
  const boxCashout = await store.upsertBox('CLI-A', {
    boxId: 'BOX-BON-2',
    projectId: 'villa-greve-chianti',
    capitalCents: 1000000, // 10.000,00 EUR
    roiAnnualPercent: 18,
    paymentTrace: 'CRO-99112233',
    closedMovementLabel: 'Bonifico SEPA CRO-99112233',
    closedAt: new Date(closedMs).toISOString(),
    nowDate: new Date(beforeReopenMs)
  });
  assert.equal(boxCashout.reopenAt, '2026-01-13T10:00:00.000Z');
  assert.equal(boxCashout.status, 'MATURING');

  const sentEmails = [];
  let shouldFailEmail = false;

  const env = {
    PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
    RESEND_API_KEY: 're_mock_key_for_unit_test_only',
    EMAIL_FROM: 'Toscan Costruzioni <noreply@bluearroyo.it>'
  };

  const handler = createLedgerHandler({
    store,
    env,
    nowMs: () => currentNowMs,
    fetchImpl: async (url, opts) => {
      if (url === 'https://api.resend.com/emails') {
        if (shouldFailEmail) {
          return { ok: false, status: 502, async text() { return 'Upstream error'; } };
        }
        const parsed = JSON.parse(opts.body);
        sentEmails.push(parsed);
        return { ok: true, status: 201, async json() { return { id: `email_${sentEmails.length}` }; } };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  const tokenA = ledgerLib.signClientToken('CLI-A', TOKEN_SECRET, 86400, beforeReopenMs);
  const tokenB = ledgerLib.signClientToken('CLI-B', TOKEN_SECRET, 86400, beforeReopenMs);

  // Prima di +12 mesi: entrambi Reinvesti e Incassa devono fallire con 409 BOX_NOT_REOPENED_YET
  const resEarly = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${tokenA}` },
    bodyObj: { action: 'reinvest', boxId: 'BOX-BON-2', targetProjectId: 'villa-greve-chianti' }
  }), resEarly);
  assert.equal(resEarly.statusCode, 409);
  assert.equal(resEarly.json().code, 'BOX_NOT_REOPENED_YET');

  // Avanziamo oltre +12 mesi -> Box riaperta!
  currentNowMs = afterReopenMs;
  const getRes = makeRes();
  await handler(makeReq({ method: 'GET', headers: { authorization: `Bearer ${tokenA}` } }), getRes);
  assert.equal(getRes.statusCode, 200);
  const getJson = getRes.json();
  assert.equal(getJson.verifiedProjects.length, 1);
  assert.equal(getJson.investmentBoxes.length, 2);
  const b1 = getJson.investmentBoxes.find(b => b.paymentTrace === 'CRO-88441122');
  const b2 = getJson.investmentBoxes.find(b => b.boxId === 'BOX-BON-2');
  assert.equal(b1.status, 'REOPENED');
  assert.equal(b2.status, 'REOPENED');

  // Anti-IDOR cross-client: CLI-B non puo incassare o reinvestire Box di CLI-A
  const resIdor = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${tokenB}` },
    bodyObj: { action: 'cashout', boxId: 'BOX-BON-2', accountHolder: 'Altro', iban: makeValidTestIban() }
  }), resIdor);
  assert.equal(resIdor.statusCode, 404);
  assert.equal(sentEmails.length, 0);

  // CSRF: Origin esterna bloccata con 403
  const resCsrf = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${tokenA}`, origin: 'https://evil.example', host: 'toscancostruzioni.it' },
    bodyObj: { action: 'reinvest', boxId: b1.boxId, targetProjectId: 'villa-greve-chianti' }
  }), resCsrf);
  assert.equal(resCsrf.statusCode, 403);

  // Reinvesti rifiuta progetto finto o dismesso non presente nel catalogo ufficiale
  const resFakeProj = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${tokenA}` },
    bodyObj: { action: 'reinvest', boxId: b1.boxId, targetProjectId: 'villa-claudia' }
  }), resFakeProj);
  assert.equal(resFakeProj.statusCode, 400);
  assert.equal(resFakeProj.json().code, 'INVALID_PROJECT_ID');

  // Reinvesti sul progetto ufficiale (Villa Greve in Chianti) -> crea nuova Box +12 mesi
  const resReinvest = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${tokenA}` },
    bodyObj: { action: 'reinvest', boxId: b1.boxId, targetProjectId: 'villa-greve-chianti' }
  }), resReinvest);
  assert.equal(resReinvest.statusCode, 200);
  const reinvJson = resReinvest.json();
  assert.equal(reinvJson.ok, true);
  assert.equal(reinvJson.newBox.projectId, 'villa-greve-chianti');
  assert.equal(reinvJson.newBox.projectName, 'Villa Greve in Chianti');
  assert.equal(reinvJson.newBox.status, 'MATURING');
  assert.equal(reinvJson.newBox.capitalCents, 2000000);
  assert.equal(reinvJson.newBox.reopenAt, '2027-01-13T10:00:01.000Z');
  const oldB1After = reinvJson.summary.investmentBoxes.find(b => b.boxId === b1.boxId);
  assert.equal(oldB1After.status, 'REINVESTED');

  // Validazione IBAN su Incassa -> IBAN invalido bloccato con 400
  const resBadIban = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${tokenA}` },
    bodyObj: { action: 'cashout', boxId: 'BOX-BON-2', accountHolder: 'Elena Bianchi', iban: makeInvalidTestIban() }
  }), resBadIban);
  assert.equal(resBadIban.statusCode, 400);
  assert.equal(resBadIban.json().code, 'INVALID_IBAN');

  // Fail-closed su errore invio email (502) -> la Box resta REOPENED e NON viene marcata pagata/richiesta!
  shouldFailEmail = true;
  const resFailMail = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${tokenA}` },
    bodyObj: { action: 'cashout', boxId: 'BOX-BON-2', accountHolder: 'Elena Bianchi', iban: makeValidTestIban() }
  }), resFailMail);
  assert.equal(resFailMail.statusCode, 502);
  assert.equal(resFailMail.json().code, 'EMAIL_DELIVERY_FAILED');
  const b2StillReopened = await store.getClientBox('CLI-A', 'BOX-BON-2', new Date(afterReopenMs));
  assert.equal(b2StillReopened.status, 'REOPENED');

  // Fail-closed senza RESEND_API_KEY (503)
  const handlerNoResend = createLedgerHandler({
    store,
    env: { PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET },
    nowMs: () => afterReopenMs
  });
  const resNoMailCfg = makeRes();
  await handlerNoResend(makeReq({
    headers: { authorization: `Bearer ${tokenA}` },
    bodyObj: { action: 'cashout', boxId: 'BOX-BON-2', accountHolder: 'Elena Bianchi', iban: makeValidTestIban() }
  }), resNoMailCfg);
  assert.equal(resNoMailCfg.statusCode, 503);
  assert.equal(resNoMailCfg.json().code, 'EMAIL_NOT_CONFIGURED');

  // Incassa valido con Resend attivo -> 200 + email completa ad admin@bluearroyo.it + messaggio esatto
  shouldFailEmail = false;
  const resCashOk = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${tokenA}` },
    bodyObj: { action: 'cashout', boxId: 'BOX-BON-2', accountHolder: 'Elena Bianchi', iban: makeValidTestIban() }
  }), resCashOk);
  assert.equal(resCashOk.statusCode, 200);
  const cashJson = resCashOk.json();
  assert.equal(cashJson.ok, true);
  assert.equal(cashJson.message, CASHOUT_POPUP_MESSAGE);
  assert.equal(cashJson.message, 'I frutti del tuo investimento sono in cammino!');
  assert.equal(cashJson.box.status, 'CASHED_OUT_REQUESTED');

  // Verifica contenuti obbligatori dell'email inviata ad admin@bluearroyo.it
  assert.equal(sentEmails.length, 1);
  const emailSent = sentEmails[0];
  assert.deepEqual(emailSent.to, ['admin@bluearroyo.it']);
  assert.match(emailSent.text, /Elena Bianchi/);
  assert.match(emailSent.text, new RegExp(makeValidTestIban()));
  assert.match(emailSent.text, /BOX-BON-2/);
  assert.match(emailSent.text, /Villa Greve in Chianti/);
  assert.match(emailSent.text, /Bonifico SEPA CRO-99112233/);
  assert.match(emailSent.text, /CRO-99112233/);
  assert.match(emailSent.text, /18%/);
  assert.match(emailSent.text, /10\.000,00/);
  assert.match(emailSent.text, /1\.800,00/);
  assert.match(emailSent.text, /11\.800,00/);

  // Idempotenza anti doppio-incasso: secondo tentativo su BOX-BON-2 -> 409 e ZERO email duplicate
  const resDoubleCash = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${tokenA}` },
    bodyObj: { action: 'cashout', boxId: 'BOX-BON-2', accountHolder: 'Elena Bianchi', iban: makeValidTestIban() }
  }), resDoubleCash);
  assert.equal(resDoubleCash.statusCode, 409);
  assert.equal(resDoubleCash.json().code, 'BOX_ALREADY_CASHED_OUT');
  assert.equal(sentEmails.length, 1);
});

function createPostgrestMockFetch(tables, optsHook = {}) {
  function matchAtom(row, k, cond) {
    if (cond.startsWith('eq.')) {
      return String(row[k] ?? '') === cond.slice(3);
    }
    if (cond.startsWith('in.(') && cond.endsWith(')')) {
      const list = cond.slice(4, -1).split(',');
      return list.includes(String(row[k] ?? ''));
    }
    if (cond === 'is.null') {
      return row[k] === null || row[k] === undefined;
    }
    if (cond.startsWith('gt.')) {
      return Number(row[k] ?? 0) > Number(cond.slice(3));
    }
    if (cond.startsWith('lte.')) {
      const rhs = Date.parse(cond.slice(4));
      const lhs = Date.parse(String(row[k] || ''));
      return Number.isFinite(rhs) && Number.isFinite(lhs) && lhs <= rhs;
    }
    if (cond.startsWith('lt.')) {
      const rhs = Date.parse(cond.slice(3));
      const lhs = Date.parse(String(row[k] || ''));
      return Number.isFinite(rhs) && Number.isFinite(lhs) && lhs < rhs;
    }
    return true;
  }

  function matchesFilters(row, searchParams) {
    for (const [k, v] of searchParams.entries()) {
      if (k === 'select' || k === 'order' || k === 'on_conflict') continue;
      if (k === 'or' && v.startsWith('(') && v.endsWith(')')) {
        const clauses = v.slice(1, -1).split(',');
        const anyMatched = clauses.some((clause) => {
          const dotIdx = clause.indexOf('.');
          if (dotIdx <= 0) return false;
          const col = clause.slice(0, dotIdx);
          const cond = clause.slice(dotIdx + 1);
          return matchAtom(row, col, cond);
        });
        if (!anyMatched) return false;
        continue;
      }
      if (!matchAtom(row, k, v)) return false;
    }
    return true;
  }

  return async (fullUrl, opts = {}) => {
    const u = new URL(fullUrl);
    const table = u.pathname.replace('/rest/v1/', '');
    const method = (opts.method || 'GET').toUpperCase();
    if (typeof optsHook.intercept === 'function') {
      const custom = await optsHook.intercept(table, method, u, opts);
      if (custom) return custom;
    }
    if (!tables[table]) {
      return { ok: false, status: 404, async text() { return JSON.stringify({ code: 'PGRST205', message: `Missing table ${table}` }); } };
    }
    if (method === 'GET') {
      const rows = tables[table].filter(r => matchesFilters(r, u.searchParams)).map(r => Object.assign({}, r));
      return { ok: true, status: 200, async text() { return JSON.stringify(rows); } };
    }
    if (method === 'POST') {
      const row = JSON.parse(opts.body);
      const conflict = u.searchParams.get('on_conflict');
      const cols = conflict ? conflict.split(',') : null;
      const prefer = String((opts.headers && opts.headers.Prefer) || '');
      const arr = tables[table];
      const idx = cols ? arr.findIndex(r => cols.every(c => r[c] === row[c])) : -1;
      if (idx >= 0) {
        if (!prefer.includes('ignore-duplicates')) {
          arr[idx] = Object.assign({}, arr[idx], row);
        }
      } else {
        arr.push(Object.assign({}, row));
      }
      return { ok: true, status: 201, async text() { return ''; } };
    }
    if (method === 'PATCH') {
      const patch = JSON.parse(opts.body);
      const prefer = String((opts.headers && opts.headers.Prefer) || '');
      const updated = [];
      for (const r of tables[table]) {
        if (matchesFilters(r, u.searchParams)) {
          Object.assign(r, patch);
          updated.push(Object.assign({}, r));
        }
      }
      if (prefer.includes('return=representation')) {
        return { ok: true, status: 200, async text() { return JSON.stringify(updated); } };
      }
      return { ok: true, status: 204, async text() { return ''; } };
    }
    if (method === 'DELETE') {
      tables[table] = tables[table].filter(r => !matchesFilters(r, u.searchParams));
      return { ok: true, status: 204, async text() { return ''; } };
    }
    return { ok: false, status: 400, async text() { return 'Unsupported'; } };
  };
}

test('SupabaseStore pri_investment_boxes: persistenza, atomic CAS anti doppio-incasso, rollback e fail-closed', async () => {
  const tables = {
    pri_clients: [],
    pri_projects: [],
    pri_transactions: [],
    pri_stripe_events: [],
    pri_pending_refunds: [],
    pri_investment_boxes: [],
    pri_project_configs: []
  };
  let failNextChildInsert = false;
  const mockFetch = createPostgrestMockFetch(tables, {
    intercept: async (table, method, _u, opts) => {
      if (failNextChildInsert && table === 'pri_investment_boxes' && method === 'POST') {
        const body = JSON.parse(opts.body);
        if (body.parent_box_id) {
          failNextChildInsert = false;
          return { ok: false, status: 500, async text() { return 'Simulated child insert failure'; } };
        }
      }
      return null;
    }
  });

  const sb = ledgerLib.createSupabaseLedgerStore({
    url: 'https://example.supabase.co',
    apiKey: 'mock-key',
    fetchImpl: mockFetch
  });

  // 1) applyStripeEvent persiste roi_annual_percent, payment_trace e crea pri_investment_boxes
  const closedAtMs = Date.UTC(2025, 0, 13, 9, 0, 0);
  await sb.applyStripeEvent({
    id: 'evt_sb_pay_1',
    type: 'payment_intent.succeeded',
    created: Math.floor(closedAtMs / 1000),
    data: {
      object: {
        id: 'pi_sb_001',
        amount_received: 1500000,
        currency: 'eur',
        metadata: {
          client_code: 'CLI-SB',
          project_id: 'villa-greve-chianti',
          roi_annual_percent: '20',
          payment_trace: 'CRO-SB-777'
        }
      }
    }
  });
  assert.equal(tables.pri_transactions.length, 1);
  assert.equal(tables.pri_transactions[0].roi_annual_percent, 20);
  assert.equal(tables.pri_transactions[0].payment_trace, 'CRO-SB-777');
  assert.equal(tables.pri_investment_boxes.length, 1);
  const boxId = tables.pri_investment_boxes[0].box_id;

  // Cross-client collision su boxId esistente -> fail 409
  await assert.rejects(
    () => sb.upsertBox('CLI-OTHER', { boxId, projectId: 'villa-greve-chianti', capitalCents: 100000 }),
    (err) => err && err.statusCode === 409
  );

  // 2) Lock atomico concorrente su Incassa: seconda chiamata concorrente bloccata, rilascio su mail fallita e poi successo
  const nowAfter = new Date('2026-01-13T09:00:00.000Z');
  let sentCount = 0;
  let mailBehavior = 'corrupt200';
  let holdMailResolve = null;
  let mailStartedPromise = null;

  const handler = createLedgerHandler({
    store: sb,
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      RESEND_API_KEY: 're_mock_sb_test',
      EMAIL_FROM: 'Toscan Costruzioni <noreply@bluearroyo.it>'
    },
    nowMs: () => nowAfter.getTime(),
    fetchImpl: async (url) => {
      if (url === 'https://api.resend.com/emails') {
        if (mailBehavior === 'corrupt200') {
          return { ok: true, status: 200, async text() { return 'not-valid-json'; }, async json() { throw new SyntaxError('bad'); } };
        }
        if (mailBehavior === 'hold') {
          sentCount += 1;
          await new Promise((resolve) => {
            holdMailResolve = resolve;
            if (mailStartedPromise) mailStartedPromise();
          });
          return {
            ok: true,
            status: 201,
            async json() { return { id: `em_${sentCount}` }; },
            async text() { return JSON.stringify({ id: `em_${sentCount}` }); }
          };
        }
        sentCount += 1;
        return {
          ok: true,
          status: 201,
          async json() { return { id: `em_${sentCount}` }; },
          async text() { return JSON.stringify({ id: `em_${sentCount}` }); }
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  const tokenSb = ledgerLib.signClientToken('CLI-SB', TOKEN_SECRET, 86400, nowAfter.getTime());

  // 2a) JSON 200 corrotto da Resend -> fail-closed 502 EMAIL_INVALID_RESPONSE e lock rilasciato
  const resCorrupt = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${tokenSb}` },
    bodyObj: { action: 'cashout', boxId, accountHolder: 'Giulia Conti', iban: makeValidTestIban() }
  }), resCorrupt);
  assert.equal(resCorrupt.statusCode, 502);
  assert.equal(resCorrupt.json().code, 'EMAIL_INVALID_RESPONSE');
  assert.equal(tables.pri_investment_boxes[0].cashout_lock_token, null);

  // 2b) Due richieste concorrenti sullo stesso handler: claim DB blocca la seconda mentre Resend e in volo -> 1 sola email!
  mailBehavior = 'hold';
  const started = new Promise((resolve) => { mailStartedPromise = resolve; });
  const r1 = makeRes();
  const r2 = makeRes();
  const p1 = handler(makeReq({
    headers: { authorization: `Bearer ${tokenSb}` },
    bodyObj: { action: 'cashout', boxId, accountHolder: 'Giulia Conti', iban: makeValidTestIban() }
  }), r1);
  await started;
  const p2 = handler(makeReq({
    headers: { authorization: `Bearer ${tokenSb}` },
    bodyObj: { action: 'cashout', boxId, accountHolder: 'Giulia Conti', iban: makeValidTestIban() }
  }), r2);
  await p2;
  holdMailResolve();
  await p1;
  assert.equal(r1.statusCode, 200);
  assert.equal(r2.statusCode, 409);
  assert.equal(sentCount, 1);
  assert.equal(r1.json().box.status, 'CASHED_OUT_REQUESTED');
  assert.equal(r1.json().box.interestCents, 300000);
  assert.equal(r1.json().box.totalPayoutCents, 1800000);

  // 3) Reinvestimento con rollback se fallisce inserimento Box figlia
  const boxReinvId = 'BOX-SB-REINV-1';
  await sb.upsertBox('CLI-SB', {
    boxId: boxReinvId,
    projectId: 'villa-greve-chianti',
    capitalCents: 1000000,
    roiAnnualPercent: 16,
    paymentTrace: 'CRO-SB-REINV',
    closedAt: '2025-01-13T09:00:00.000Z',
    nowDate: nowAfter
  });
  failNextChildInsert = true;
  await assert.rejects(() => sb.reinvestBox({
    clientCode: 'CLI-SB',
    boxId: boxReinvId,
    targetProjectId: 'villa-greve-chianti',
    nowDate: nowAfter
  }));
  const rolledBack = await sb.getClientBox('CLI-SB', boxReinvId, nowAfter);
  assert.equal(rolledBack.status, 'REOPENED');

  // 4) Tabella pri_investment_boxes mancante -> getClientSummary DEVE fallire (zero fallback silenzioso)
  const tablesMissing = {
    pri_clients: [],
    pri_projects: [],
    pri_transactions: [],
    pri_stripe_events: [],
    pri_pending_refunds: []
  };
  const sbBroken = ledgerLib.createSupabaseLedgerStore({
    url: 'https://example.supabase.co',
    apiKey: 'mock-key',
    fetchImpl: createPostgrestMockFetch(tablesMissing)
  });
  await assert.rejects(() => sbBroken.getClientSummary('CLI-SB'), /Supabase REST 404/);

  // 5) Lock scaduto (>120s) viene recuperato automaticamente (anti self-DoS) e rimborso mid-flight su capital_cents blocca cashout
  const lockExpiryBoxId = 'BOX-SB-TTL-1';
  await sb.upsertBox('CLI-SB', {
    boxId: lockExpiryBoxId,
    projectId: 'villa-greve-chianti',
    capitalCents: 1000000,
    roiAnnualPercent: 18,
    paymentTrace: 'CRO-SB-TTL',
    closedAt: '2025-01-13T09:00:00.000Z',
    nowDate: nowAfter
  });
  const staleClaim = await sb.claimBoxForCashout({
    clientCode: 'CLI-SB',
    boxId: lockExpiryBoxId,
    nowDate: nowAfter,
    claimToken: 'stale-token-1'
  });
  assert.equal(staleClaim.ok, true);
  const immediateSecond = await sb.claimBoxForCashout({
    clientCode: 'CLI-SB',
    boxId: lockExpiryBoxId,
    nowDate: new Date(nowAfter.getTime() + 30000),
    claimToken: 'fresh-token-too-early'
  });
  assert.equal(immediateSecond.ok, false);
  assert.equal(immediateSecond.code, 'BOX_CASHOUT_IN_PROGRESS');
  const reclaimedAfterTtl = await sb.claimBoxForCashout({
    clientCode: 'CLI-SB',
    boxId: lockExpiryBoxId,
    nowDate: new Date(nowAfter.getTime() + 130000),
    claimToken: 'reclaimed-token-2'
  });
  assert.equal(reclaimedAfterTtl.ok, true);
  const mismatchRes = await sb.markBoxCashedOutRequested({
    clientCode: 'CLI-SB',
    boxId: lockExpiryBoxId,
    accountHolder: 'Giulia Conti',
    ibanMasked: 'IT60 **** **** 3456',
    cashoutEmailId: 'em_mismatch',
    nowDate: new Date(nowAfter.getTime() + 130000),
    claimToken: 'reclaimed-token-2',
    expectedCapitalCents: 500000
  });
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.code, 'BOX_CASHOUT_CONFLICT');
  const rowStillLocked = tables.pri_investment_boxes.find(r => r.box_id === lockExpiryBoxId);
  assert.equal(rowStillLocked.cashout_lock_token, 'reclaimed-token-2');

  // 6) Rimborso parziale su Box custom (boxId custom legato via source_tx_key) sincronizza capital_cents DB -> cashout usa netto aggiornato senza 409
  const customTxEvent = {
    id: 'evt_custom_roi_1',
    type: 'payment_intent.succeeded',
    created: Math.floor(Date.UTC(2025, 0, 10, 9, 0, 0) / 1000),
    data: {
      object: {
        id: 'pi_custom_box_1',
        amount_received: 1000000,
        currency: 'eur',
        metadata: { client_code: 'CLI-SB', project_id: 'villa-greve-chianti' }
      }
    }
  };
  await sb.applyStripeEvent(customTxEvent);
  // Secondo evento sullo stesso pi con ROI esplicito 20% aggiorna roi_annual_percent da 15% a 20%
  await sb.applyStripeEvent({
    id: 'evt_custom_roi_2',
    type: 'checkout.session.completed',
    created: Math.floor(Date.UTC(2025, 0, 10, 9, 1, 0) / 1000),
    data: {
      object: {
        id: 'cs_custom_box_2',
        payment_status: 'paid',
        payment_intent: 'pi_custom_box_1',
        amount_total: 1000000,
        currency: 'eur',
        metadata: { client_code: 'CLI-SB', roi_annual_percent: '20' }
      }
    }
  });
  const txRowAfterRoi = tables.pri_transactions.find(t => t.tx_key === 'pi:pi_custom_box_1');
  assert.equal(txRowAfterRoi.roi_annual_percent, 20);
  const autoBoxAfterRoi = tables.pri_investment_boxes.find(b => b.source_tx_key === 'pi:pi_custom_box_1');
  assert.equal(autoBoxAfterRoi.roi_annual_percent, 20);

  await sb.upsertBox('CLI-SB', {
    boxId: 'BOX-CUSTOM-SOURCE-1',
    projectId: 'villa-greve-chianti',
    capitalCents: 1000000,
    roiAnnualPercent: 20,
    paymentTrace: 'CRO-CUSTOM-1',
    sourceTxKey: 'pi:pi_custom_box_1',
    closedAt: '2025-01-10T09:00:00.000Z',
    nowDate: nowAfter
  });
  await sb.applyStripeEvent({
    id: 'evt_custom_refund_1',
    type: 'charge.refunded',
    created: Math.floor(Date.UTC(2025, 2, 1, 9, 0, 0) / 1000),
    data: {
      object: {
        id: 'ch_custom_1',
        payment_intent: 'pi_custom_box_1',
        amount: 1000000,
        amount_refunded: 400000,
        currency: 'eur',
        metadata: { client_code: 'CLI-SB' }
      }
    }
  });
  const customRowAfterRef = tables.pri_investment_boxes.find(r => r.box_id === 'BOX-CUSTOM-SOURCE-1');
  assert.equal(customRowAfterRef.capital_cents, 600000);

  mailBehavior = 'ok';
  const resCustomCash = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${tokenSb}` },
    bodyObj: { action: 'cashout', boxId: 'BOX-CUSTOM-SOURCE-1', accountHolder: 'Giulia Conti', iban: makeValidTestIban() }
  }), resCustomCash);
  assert.equal(resCustomCash.statusCode, 200);
  assert.equal(resCustomCash.json().box.capitalCents, 600000);
});

test('Red Team edge cases: rimborso dopo Reinvesti riduce Box figlia, FileLedgerStore rifiuta array JSON, addTwelveMonthsIso rifiuta non-string', async () => {
  assert.throws(() => projectsLib.addTwelveMonthsIso(12345));
  assert.throws(() => projectsLib.addTwelveMonthsIso(null));

  // Rimborso post-reinvestimento riduce il capitale della Box figlia
  const store = ledgerLib.createMemoryLedgerStore();
  const t0 = Date.UTC(2025, 0, 10, 12, 0, 0);
  const t1 = Date.UTC(2026, 0, 11, 12, 0, 0);
  await store.applyStripeEvent({
    id: 'evt_chain_pay',
    type: 'payment_intent.succeeded',
    created: Math.floor(t0 / 1000),
    data: {
      object: {
        id: 'pi_chain_1',
        amount_received: 2000000,
        currency: 'eur',
        metadata: { client_code: 'CLI-CHAIN', project_id: 'villa-greve-chianti' }
      }
    }
  });
  const sum1 = await store.getClientSummary('CLI-CHAIN', { nowDate: new Date(t1) });
  const parentId = sum1.investmentBoxes[0].boxId;
  const reinv = await store.reinvestBox({
    clientCode: 'CLI-CHAIN',
    boxId: parentId,
    targetProjectId: 'villa-greve-chianti',
    nowDate: new Date(t1)
  });
  assert.equal(reinv.ok, true);
  assert.equal(reinv.newBox.capitalCents, 2000000);

  await store.applyStripeEvent({
    id: 'evt_chain_refund',
    type: 'charge.refunded',
    created: Math.floor(t1 / 1000) + 60,
    data: {
      object: {
        id: 'ch_chain_1',
        payment_intent: 'pi_chain_1',
        amount: 2000000,
        amount_refunded: 1200000,
        currency: 'eur',
        metadata: { client_code: 'CLI-CHAIN' }
      }
    }
  });
  const sum2 = await store.getClientSummary('CLI-CHAIN', { nowDate: new Date(t1) });
  const childAfterRefund = sum2.investmentBoxes.find(b => b.boxId === reinv.newBox.boxId);
  assert.equal(childAfterRefund.capitalCents, 800000);

  // FileLedgerStore rifiuta file con array JSON corrotto
  const fs = await import('node:fs');
  const tmpFile = `/tmp/toscan-pri-array-corrupt-${crypto.randomUUID()}.json`;
  fs.writeFileSync(tmpFile, '[]', 'utf8');
  try {
    const fileStore = ledgerLib.createFileLedgerStore(tmpFile);
    await assert.rejects(() => fileStore.getClientSummary('CLI-X'), /struttura JSON non valida/);
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});
