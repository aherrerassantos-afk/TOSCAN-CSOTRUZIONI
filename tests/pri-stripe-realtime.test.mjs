import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ledgerLib = require('../lib/pri-stripe-ledger.js');
const { createWebhookHandler } = require('../api/stripe-webhook.js');
const { createLedgerHandler } = require('../api/pri-ledger.js');

const WEBHOOK_SECRET = 'whsec_test_toscan_pri_secret_2026';
const TOKEN_SECRET = 'pri_client_hmac_secret_test_2026';
const STRIPE_KEY = 'sk_test_mock_key_for_unit_tests_only';

function buildStripeSig(rawBody, secret, timestampSec) {
  const payload = `${timestampSec}.${rawBody}`;
  const sig = crypto.createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

function makeReq({ method = 'POST', url = '/', headers = {}, rawBody = '' }) {
  const stream = Readable.from(rawBody ? [Buffer.from(rawBody, 'utf8')] : []);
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
    json() { return JSON.parse(bodyStr || '{}'); },
    text() { return bodyStr; }
  };
}

test('Stripe webhook: fail-closed 503 senza STRIPE_WEBHOOK_SECRET e 413 oltre 1 MiB', async () => {
  const store = ledgerLib.createMemoryLedgerStore();
  const handlerNoSec = createWebhookHandler({ store, env: {} });
  const raw = JSON.stringify({ id: 'evt_no_sec', type: 'checkout.session.completed', data: { object: {} } });
  const res503 = makeRes();
  await handlerNoSec(makeReq({ method: 'POST', rawBody: raw, headers: { 'stripe-signature': 't=1700000000,v1=' + 'a'.repeat(64) } }), res503);
  assert.equal(res503.statusCode, 503);
  assert.equal(res503.getHeader('cache-control'), 'no-store');
  assert.equal(res503.getHeader('x-robots-tag'), 'noindex, nofollow');
  assert.match(res503.json().error, /STRIPE_WEBHOOK_SECRET/);

  const nowSec = 1765536000;
  const handler = createWebhookHandler({ store, env: { STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET }, nowSeconds: () => nowSec });
  const hugePayload = 'x'.repeat(1048576 + 32);
  const res413 = makeRes();
  await handler(makeReq({ method: 'POST', rawBody: hugePayload, headers: { 'stripe-signature': buildStripeSig('x', WEBHOOK_SECRET, nowSec) } }), res413);
  assert.equal(res413.statusCode, 413);
});

test('Stripe webhook: rifiuta firma falsificata e timestamp scaduto con 400', async () => {
  const nowSec = 1765536000;
  const store = ledgerLib.createMemoryLedgerStore();
  const handler = createWebhookHandler({
    store,
    env: { STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET },
    nowSeconds: () => nowSec
  });

  const payload = JSON.stringify({
    id: 'evt_bad_sig',
    type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_1', amount_received: 15000, currency: 'eur', metadata: { client_code: 'CLI-1' } } }
  });

  const forgedSig = `t=${nowSec},v1=${'0'.repeat(64)}`;
  const resForged = makeRes();
  await handler(makeReq({ rawBody: payload, headers: { 'stripe-signature': forgedSig } }), resForged);
  assert.equal(resForged.statusCode, 400);
  assert.equal(resForged.json().code, 'INVALID_SIGNATURE');

  const expiredTs = nowSec - 600;
  const expiredSig = buildStripeSig(payload, WEBHOOK_SECRET, expiredTs);
  const resExpired = makeRes();
  await handler(makeReq({ rawBody: payload, headers: { 'stripe-signature': expiredSig } }), resExpired);
  assert.equal(resExpired.statusCode, 400);
  assert.equal(resExpired.json().code, 'TIMESTAMP_EXPIRED');

  const summary = await store.getClientSummary('CLI-1');
  assert.equal(summary.paidCents, 0);
  assert.equal(summary.transactions.length, 0);
});

test('Stripe webhook: idempotenza su doppio event.id, deduplica checkout+payment_intent e subscription checkout+invoice.paid', async () => {
  const nowSec = 1765536000;
  const store = ledgerLib.createMemoryLedgerStore();
  await store.upsertClient('CLI-IDEM', { clientName: 'Cliente Chianti Srl', totalBudgetCents: 200000 });

  const handler = createWebhookHandler({
    store,
    env: { STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET },
    nowSeconds: () => nowSec
  });

  const checkoutEvt = JSON.stringify({
    id: 'evt_cs_1',
    type: 'checkout.session.completed',
    created: nowSec,
    data: {
      object: {
        id: 'cs_test_1',
        payment_status: 'paid',
        payment_intent: 'pi_shared_100',
        amount_total: 15000,
        currency: 'eur',
        metadata: {
          client_code: 'CLI-IDEM',
          project_id: 'PRJ-FI',
          project_name: 'Villa Greve in Chianti',
          phase_index: '2',
          phase_label: 'Progetto & Permessi'
        }
      }
    }
  });

  const sig1 = buildStripeSig(checkoutEvt, WEBHOOK_SECRET, nowSec);
  const res1 = makeRes();
  await handler(makeReq({ rawBody: checkoutEvt, headers: { 'stripe-signature': sig1 } }), res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.json().duplicate, false);

  const resDup = makeRes();
  await handler(makeReq({ rawBody: checkoutEvt, headers: { 'stripe-signature': sig1 } }), resDup);
  assert.equal(resDup.statusCode, 200);
  assert.equal(resDup.json().duplicate, true);

  const piEvt = JSON.stringify({
    id: 'evt_pi_1',
    type: 'payment_intent.succeeded',
    created: nowSec + 5,
    data: {
      object: {
        id: 'pi_shared_100',
        amount_received: 15000,
        currency: 'eur',
        metadata: { client_code: 'CLI-IDEM' }
      }
    }
  });
  const resPi = makeRes();
  await handler(makeReq({ rawBody: piEvt, headers: { 'stripe-signature': buildStripeSig(piEvt, WEBHOOK_SECRET, nowSec + 5) } }), resPi);
  assert.equal(resPi.statusCode, 200);

  // Subscription checkout senza payment_intent + invoice.paid collegata allo stesso invoice id
  const subCsEvt = JSON.stringify({
    id: 'evt_sub_cs',
    type: 'checkout.session.completed',
    created: nowSec + 10,
    data: {
      object: {
        id: 'cs_sub_1',
        payment_status: 'paid',
        payment_intent: null,
        invoice: 'in_sub_shared_1',
        amount_total: 25000,
        currency: 'eur',
        metadata: { client_code: 'CLI-IDEM', project_id: 'PRJ-FI' }
      }
    }
  });
  const resSubCs = makeRes();
  await handler(makeReq({ rawBody: subCsEvt, headers: { 'stripe-signature': buildStripeSig(subCsEvt, WEBHOOK_SECRET, nowSec + 10) } }), resSubCs);
  assert.equal(resSubCs.statusCode, 200);

  const subInvEvt = JSON.stringify({
    id: 'evt_sub_inv',
    type: 'invoice.paid',
    created: nowSec + 12,
    data: {
      object: {
        id: 'in_sub_shared_1',
        payment_intent: null,
        amount_paid: 25000,
        currency: 'eur',
        metadata: { client_code: 'CLI-IDEM', project_id: 'PRJ-FI' }
      }
    }
  });
  const resSubInv = makeRes();
  await handler(makeReq({ rawBody: subInvEvt, headers: { 'stripe-signature': buildStripeSig(subInvEvt, WEBHOOK_SECRET, nowSec + 12) } }), resSubInv);
  assert.equal(resSubInv.statusCode, 200);

  const summary = await store.getClientSummary('CLI-IDEM');
  assert.equal(summary.paidCents, 40000);
  assert.equal(summary.remainingCents, 160000);
  assert.equal(summary.transactions.length, 2);
  assert.equal(summary.allocations[0].projectId, 'PRJ-FI');
});

test('Stripe webhook: pagamento, invoice.paid, rimborso via charge_id e rimborso out-of-order', async () => {
  const nowSec = 1765536000;
  const store = ledgerLib.createMemoryLedgerStore();
  await store.upsertClient('CLI-FLOW', { clientName: 'Cliente Chianti Srl', totalBudgetCents: 200000 });

  const handler = createWebhookHandler({
    store,
    env: { STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET },
    nowSeconds: () => nowSec
  });

  // 1. Rimborso out-of-order arriva PRIMA del pagamento pi_ooo_1
  const evtRefFirst = JSON.stringify({
    id: 'evt_ref_ooo',
    type: 'charge.refunded',
    created: nowSec,
    data: {
      object: {
        id: 'ch_ooo_1',
        payment_intent: 'pi_ooo_1',
        amount: 40000,
        amount_refunded: 15000,
        currency: 'eur'
      }
    }
  });
  const resRefFirst = makeRes();
  await handler(makeReq({ rawBody: evtRefFirst, headers: { 'stripe-signature': buildStripeSig(evtRefFirst, WEBHOOK_SECRET, nowSec) } }), resRefFirst);
  assert.equal(resRefFirst.statusCode, 200);

  // 2. Arriva il pagamento pi_ooo_1 -> il rimborso bufferizzato viene applicato automaticamente
  const evtPayOoo = JSON.stringify({
    id: 'evt_pay_ooo',
    type: 'payment_intent.succeeded',
    created: nowSec + 5,
    data: {
      object: {
        id: 'pi_ooo_1',
        latest_charge: 'ch_ooo_1',
        amount_received: 40000,
        currency: 'eur',
        metadata: { client_code: 'CLI-FLOW', project_id: 'PRJ-1', project_name: 'Lotto 1' }
      }
    }
  });
  const resPayOoo = makeRes();
  await handler(makeReq({ rawBody: evtPayOoo, headers: { 'stripe-signature': buildStripeSig(evtPayOoo, WEBHOOK_SECRET, nowSec + 5) } }), resPayOoo);
  assert.equal(resPayOoo.statusCode, 200);

  let summary = await store.getClientSummary('CLI-FLOW');
  assert.equal(summary.paidCents, 25000);
  assert.equal(summary.transactions[0].status, 'partial_refund');

  // 3. Rimborso risolto solo tramite charge_id (payment_intent: null)
  const evtInv2 = JSON.stringify({
    id: 'evt_inv_2',
    type: 'invoice.paid',
    created: nowSec + 10,
    data: {
      object: {
        id: 'in_flow_2',
        payment_intent: null,
        charge: 'ch_only_2',
        amount_paid: 30000,
        currency: 'eur',
        metadata: { client_code: 'CLI-FLOW', project_id: 'PRJ-1', project_name: 'Lotto 1' }
      }
    }
  });
  const resInv2 = makeRes();
  await handler(makeReq({ rawBody: evtInv2, headers: { 'stripe-signature': buildStripeSig(evtInv2, WEBHOOK_SECRET, nowSec + 10) } }), resInv2);
  assert.equal(resInv2.statusCode, 200);

  const evtRefChargeOnly = JSON.stringify({
    id: 'evt_ref_ch_only',
    type: 'charge.refunded',
    created: nowSec + 15,
    data: {
      object: {
        id: 'ch_only_2',
        payment_intent: null,
        amount: 30000,
        amount_refunded: 30000,
        currency: 'eur'
      }
    }
  });
  const resRefCh = makeRes();
  await handler(makeReq({ rawBody: evtRefChargeOnly, headers: { 'stripe-signature': buildStripeSig(evtRefChargeOnly, WEBHOOK_SECRET, nowSec + 15) } }), resRefCh);
  assert.equal(resRefCh.statusCode, 200);

  summary = await store.getClientSummary('CLI-FLOW');
  assert.equal(summary.paidCents, 25000);
  const refundedTx2 = summary.transactions.find(t => t.id === 'inv:in_flow_2');
  assert.equal(refundedTx2.status, 'refunded');
  assert.equal(refundedTx2.netCents, 0);
});

test('API pri-ledger: fail-closed, rifiuta ?token= in URL, anti-IDOR, errori DB su ?session_id e verifica sessione', async () => {
  const nowMs = 1765536000000;
  const store = ledgerLib.createMemoryLedgerStore();
  await store.upsertClient('CLI-A', { clientName: 'Cliente Alpha', totalBudgetCents: 500000 });
  await store.upsertClient('CLI-B', { clientName: 'Cliente Beta', totalBudgetCents: 900000 });

  const env = {
    PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
    STRIPE_SECRET_KEY: STRIPE_KEY,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET
  };

  // 1. Senza secret -> 503
  const noSecretHandler = createLedgerHandler({ store, env: {}, nowMs: () => nowMs });
  const res503 = makeRes();
  await noSecretHandler(makeReq({ method: 'GET', url: '/api/pri-ledger', headers: { authorization: 'Bearer abc' } }), res503);
  assert.equal(res503.statusCode, 503);
  assert.equal(res503.getHeader('cache-control'), 'no-store');
  assert.equal(res503.getHeader('x-robots-tag'), 'noindex, nofollow');

  const tokenA = ledgerLib.signClientToken('CLI-A', TOKEN_SECRET, 3600, nowMs);

  // 2. Token in query string (?token=) NON accettato (anti-leakage) -> 401
  const handler = createLedgerHandler({
    store,
    env,
    nowMs: () => nowMs,
    fetchImpl: async (url) => {
      if (url.includes('cs_test_client_b')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              id: 'cs_test_client_b',
              payment_status: 'paid',
              payment_intent: 'pi_b_999',
              amount_total: 99000,
              currency: 'eur',
              metadata: { client_code: 'CLI-B', project_id: 'PRJ-B' }
            };
          }
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: 'cs_test_client_a',
            payment_status: 'paid',
            payment_intent: 'pi_a_150',
            amount_total: 15000,
            currency: 'eur',
            metadata: { client_code: 'CLI-A', project_id: 'PRJ-A', project_name: 'Casale A', phase_index: '3' }
          };
        }
      };
    }
  });

  const resQueryToken = makeRes();
  await handler(makeReq({ method: 'GET', url: `/api/pri-ledger?token=${tokenA}` }), resQueryToken);
  assert.equal(resQueryToken.statusCode, 401);

  // 3. Zero importi inventati su cliente nuovo con header Authorization
  const resFresh = makeRes();
  await handler(makeReq({
    method: 'GET',
    url: '/api/pri-ledger',
    headers: { authorization: `Bearer ${tokenA}` }
  }), resFresh);
  assert.equal(resFresh.statusCode, 200);
  const freshJson = resFresh.json();
  assert.equal(freshJson.paidCents, 0);
  assert.equal(freshJson.transactions.length, 0);
  assert.equal(freshJson.allocations.length, 0);

  // 4. Anti-IDOR su ?client=CLI-B -> 403
  const resIdorClient = makeRes();
  await handler(makeReq({
    method: 'GET',
    url: '/api/pri-ledger?client=CLI-B',
    headers: { authorization: `Bearer ${tokenA}` }
  }), resIdorClient);
  assert.equal(resIdorClient.statusCode, 403);

  // 5. Anti-IDOR su ?session_id appartenente a CLI-B -> 403
  const resIdorSession = makeRes();
  await handler(makeReq({
    method: 'GET',
    url: '/api/pri-ledger?session_id=cs_test_client_b',
    headers: { authorization: `Bearer ${tokenA}` }
  }), resIdorSession);
  assert.equal(resIdorSession.statusCode, 403);

  // 6. Errore store su applyStripeEvent durante ?session_id -> 500 esplicito (mai silent 200)
  const failingStore = {
    async applyStripeEvent() { throw new Error('DB offline'); },
    async getClientSummary() { throw new Error('DB offline'); }
  };
  const handlerFailDb = createLedgerHandler({
    store: failingStore,
    env,
    nowMs: () => nowMs,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          id: 'cs_test_client_a',
          payment_status: 'paid',
          payment_intent: 'pi_a_150',
          amount_total: 15000,
          currency: 'eur',
          metadata: { client_code: 'CLI-A' }
        };
      }
    })
  });
  const resFailDb = makeRes();
  await handlerFailDb(makeReq({
    method: 'GET',
    url: '/api/pri-ledger?session_id=cs_test_client_a',
    headers: { authorization: `Bearer ${tokenA}` }
  }), resFailDb);
  assert.equal(resFailDb.statusCode, 500);

  // 7. Verifica session_id legittimo di CLI-A -> 200 + aggiornamento idempotente
  const resOkSession = makeRes();
  await handler(makeReq({
    method: 'GET',
    url: '/api/pri-ledger?session_id=cs_test_client_a',
    headers: { authorization: `Bearer ${tokenA}` }
  }), resOkSession);
  assert.equal(resOkSession.statusCode, 200);
  const okJson = resOkSession.json();
  assert.equal(okJson.paidCents, 15000);
  assert.equal(okJson.remainingCents, 485000);
  assert.equal(okJson.allocations[0].phaseIndex, 3);
});

test('Portfolio allocations: calcolo percentuali multi-progetto, caso 0 EUR senza NaN e aggiornamento dopo webhook', async () => {
  const nowSec = 1765536000;
  const store = ledgerLib.createMemoryLedgerStore();

  await store.upsertClient('CLI-ZERO', { clientName: 'Cliente Zero', totalBudgetCents: 0, totalPortfolioCents: 0 });
  await store.upsertProject('CLI-ZERO', 'PRJ-0', { projectName: 'Progetto Vuoto', phaseIndex: 1 });
  const zeroSummary = await store.getClientSummary('CLI-ZERO');
  assert.equal(zeroSummary.paidCents, 0);
  assert.equal(zeroSummary.allocations[0].portfolioSharePct, 0);
  assert.equal(Number.isNaN(zeroSummary.allocations[0].portfolioSharePct), false);
  assert.equal(zeroSummary.unallocatedSharePct, 0);

  await store.upsertClient('CLI-PORT', {
    clientName: 'Famiglia Conti',
    totalBudgetCents: 1000000,
    totalPortfolioCents: 1000000
  });
  await store.upsertProject('CLI-PORT', 'PRJ-FI', {
    projectName: 'Residenza Storica Firenze',
    budgetCents: 600000,
    phaseIndex: 3,
    phaseLabel: 'Cantiere & SAL',
    phaseProgressPct: 75
  });
  await store.upsertProject('CLI-PORT', 'PRJ-SI', {
    projectName: 'Villa Greve in Chianti',
    budgetCents: 400000,
    phaseIndex: 2,
    phaseLabel: 'Progetto & Permessi',
    phaseProgressPct: 50
  });

  const wh = createWebhookHandler({
    store,
    env: { STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET },
    nowSeconds: () => nowSec
  });

  const evt1 = JSON.stringify({
    id: 'evt_port_1',
    type: 'checkout.session.completed',
    created: nowSec,
    data: {
      object: {
        id: 'cs_port_1',
        payment_status: 'paid',
        payment_intent: 'pi_port_1',
        amount_total: 440000,
        currency: 'eur',
        metadata: { client_code: 'CLI-PORT', project_id: 'PRJ-FI', project_name: 'Residenza Storica Firenze', phase_index: '3' }
      }
    }
  });
  const r1 = makeRes();
  await wh(makeReq({ rawBody: evt1, headers: { 'stripe-signature': buildStripeSig(evt1, WEBHOOK_SECRET, nowSec) } }), r1);
  assert.equal(r1.statusCode, 200);

  const evt2 = JSON.stringify({
    id: 'evt_port_2',
    type: 'checkout.session.completed',
    created: nowSec + 5,
    data: {
      object: {
        id: 'cs_port_2',
        payment_status: 'paid',
        payment_intent: 'pi_port_2',
        amount_total: 310000,
        currency: 'eur',
        metadata: { client_code: 'CLI-PORT', project_id: 'PRJ-SI', project_name: 'Villa Greve in Chianti', phase_index: '2' }
      }
    }
  });
  const r2 = makeRes();
  await wh(makeReq({ rawBody: evt2, headers: { 'stripe-signature': buildStripeSig(evt2, WEBHOOK_SECRET, nowSec + 5) } }), r2);
  assert.equal(r2.statusCode, 200);

  let summary = await store.getClientSummary('CLI-PORT');
  const allocFi = summary.allocations.find(a => a.projectId === 'PRJ-FI');
  const allocSi = summary.allocations.find(a => a.projectId === 'PRJ-SI');
  assert.equal(allocFi.portfolioSharePct, 44);
  assert.equal(allocFi.phaseIndex, 3);
  assert.equal(allocFi.phaseLabel, 'Cantiere & SAL');
  assert.equal(allocSi.portfolioSharePct, 31);
  assert.equal(allocSi.phaseIndex, 2);
  assert.equal(summary.unallocatedCents, 250000);
  assert.equal(summary.unallocatedSharePct, 25);

  const evt3 = JSON.stringify({
    id: 'evt_port_3',
    type: 'payment_intent.succeeded',
    created: nowSec + 10,
    data: {
      object: {
        id: 'pi_port_3',
        amount_received: 110000,
        currency: 'eur',
        metadata: { client_code: 'CLI-PORT', project_id: 'PRJ-SI', project_name: 'Villa Greve in Chianti', phase_index: '3' }
      }
    }
  });
  const r3 = makeRes();
  await wh(makeReq({ rawBody: evt3, headers: { 'stripe-signature': buildStripeSig(evt3, WEBHOOK_SECRET, nowSec + 10) } }), r3);
  assert.equal(r3.statusCode, 200);

  summary = await store.getClientSummary('CLI-PORT');
  const allocSiAfter = summary.allocations.find(a => a.projectId === 'PRJ-SI');
  assert.equal(allocSiAfter.paidCents, 420000);
  assert.equal(allocSiAfter.portfolioSharePct, 42);
  assert.equal(allocSiAfter.phaseIndex, 3);
  assert.equal(summary.unallocatedSharePct, 14);
});

test('FileStore e SupabaseStore: persistenza atomica, fail-closed su JSON corrotto, no /tmp su Vercel, e merge Supabase sicuro', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pri-file-test-'));
  const filePath = path.join(tmpDir, 'ledger.json');
  const fStore = ledgerLib.createFileLedgerStore(filePath);

  await fStore.upsertClient('CLI-FILE', { clientName: 'File Client', totalBudgetCents: 100000 });
  await fStore.applyStripeEvent({
    id: 'evt_file_1',
    type: 'payment_intent.succeeded',
    created: 1765536000,
    data: { object: { id: 'pi_f1', amount_received: 25000, currency: 'eur', metadata: { client_code: 'CLI-FILE' } } }
  });

  // Rilettura da nuova istanza FileStore
  const fStore2 = ledgerLib.createFileLedgerStore(filePath);
  const fileSum = await fStore2.getClientSummary('CLI-FILE');
  assert.equal(fileSum.paidCents, 25000);

  // Corruzione su disco -> fail-closed (non cancella/sovrascrive silenziosamente)
  fs.writeFileSync(filePath, '{corrupt json', 'utf8');
  await assert.rejects(() => fStore2.getClientSummary('CLI-FILE'), SyntaxError);

  fs.rmSync(tmpDir, { recursive: true, force: true });

  // Su Vercel in produzione senza Supabase -> fail-closed 503
  assert.throws(
    () => ledgerLib.getDefaultLedgerStore({ VERCEL: '1', VERCEL_ENV: 'production' }),
    (err) => err && err.statusCode === 503
  );

  // Supabase mock: verifica che seconda chiamata sullo stesso pi_ non sovrascriva project_id e usi ignore-duplicates su pri_stripe_events
  const tables = {
    pri_clients: [],
    pri_projects: [],
    pri_transactions: [],
    pri_stripe_events: [],
    pri_pending_refunds: [],
    pri_investment_boxes: [],
    pri_project_configs: []
  };
  let seenIgnoreDuplicates = false;
  const mockFetch = async (fullUrl, opts = {}) => {
    const u = new URL(fullUrl);
    const table = u.pathname.replace('/rest/v1/', '');
    const method = (opts.method || 'GET').toUpperCase();
    if (table === 'pri_stripe_events' && method === 'POST') {
      if ((opts.headers && opts.headers.Prefer || '').includes('ignore-duplicates')) {
        seenIgnoreDuplicates = true;
      }
      const row = JSON.parse(opts.body);
      if (!tables.pri_stripe_events.some(r => r.event_id === row.event_id)) {
        tables.pri_stripe_events.push(row);
      }
      return { ok: true, status: 201, async text() { return ''; } };
    }
    if (method === 'GET') {
      const sp = u.searchParams;
      let rows = tables[table].slice();
      for (const [k, v] of sp.entries()) {
        if (k === 'select' || k === 'order') continue;
        if (v.startsWith('eq.')) {
          const target = v.slice(3);
          rows = rows.filter(r => String(r[k]) === target);
        }
      }
      return { ok: true, status: 200, async text() { return JSON.stringify(rows); } };
    }
    if (method === 'POST') {
      const row = JSON.parse(opts.body);
      const arr = tables[table];
      const conflictCol = spConflict(u);
      const idx = conflictCol
        ? arr.findIndex(r => conflictCol.every(c => r[c] === row[c]))
        : -1;
      if (idx >= 0) arr[idx] = Object.assign({}, arr[idx], row);
      else arr.push(row);
      return { ok: true, status: 201, async text() { return ''; } };
    }
    if (method === 'PATCH') {
      const patch = JSON.parse(opts.body);
      for (const r of tables[table]) {
        let match = true;
        for (const [k, v] of u.searchParams.entries()) {
          if (v.startsWith('eq.') && String(r[k]) !== v.slice(3)) match = false;
        }
        if (match) Object.assign(r, patch);
      }
      return { ok: true, status: 204, async text() { return ''; } };
    }
    if (method === 'DELETE') {
      tables[table] = tables[table].filter(r => {
        for (const [k, v] of u.searchParams.entries()) {
          if (v.startsWith('eq.') && String(r[k]) !== v.slice(3)) return true;
        }
        return false;
      });
      return { ok: true, status: 204, async text() { return ''; } };
    }
    return { ok: false, status: 400, async text() { return 'Unsupported'; } };
  };

  function spConflict(u) {
    const c = u.searchParams.get('on_conflict');
    return c ? c.split(',') : null;
  }

  const sbStore = ledgerLib.createSupabaseLedgerStore({
    url: 'https://example.supabase.co',
    apiKey: 'mock-test-token',
    fetchImpl: mockFetch
  });

  await sbStore.applyStripeEvent({
    id: 'evt_sb_1',
    type: 'checkout.session.completed',
    created: 1765536000,
    data: {
      object: {
        id: 'cs_sb_1',
        payment_status: 'paid',
        payment_intent: 'pi_sb_1',
        amount_total: 50000,
        currency: 'eur',
        metadata: { client_code: 'CLI-SB', project_id: 'PRJ-FI', project_name: 'Firenze Suite', phase_index: '2' }
      }
    }
  });

  // Secondo evento sullo stesso pi_sb_1 SENZA project_id nei metadata -> non deve sovrascrivere PRJ-FI con 'default'
  await sbStore.applyStripeEvent({
    id: 'evt_sb_2',
    type: 'payment_intent.succeeded',
    created: 1765536005,
    data: {
      object: {
        id: 'pi_sb_1',
        latest_charge: 'ch_sb_1',
        amount_received: 50000,
        currency: 'eur',
        metadata: { client_code: 'CLI-SB' }
      }
    }
  });

  // Rimborso via charge_id su Supabase
  await sbStore.applyStripeEvent({
    id: 'evt_sb_3',
    type: 'charge.refunded',
    created: 1765536010,
    data: {
      object: {
        id: 'ch_sb_1',
        payment_intent: null,
        amount: 50000,
        amount_refunded: 20000,
        currency: 'eur'
      }
    }
  });

  const sbSum = await sbStore.getClientSummary('CLI-SB');
  assert.equal(seenIgnoreDuplicates, true);
  assert.equal(sbSum.paidCents, 30000);
  assert.equal(sbSum.allocations.length, 1);
  assert.equal(sbSum.allocations[0].projectId, 'PRJ-FI');
  assert.equal(sbSum.transactions[0].status, 'partial_refund');

  // Ordine invertito su MemoryStore: payment_intent (default) -> checkout.session (PRJ-REV) senza progetto fantasma 'default'
  const revMem = ledgerLib.createMemoryLedgerStore();
  await revMem.applyStripeEvent({
    id: 'evt_rev_pi',
    type: 'payment_intent.succeeded',
    created: 1765536000,
    data: { object: { id: 'pi_rev_1', amount_received: 35000, currency: 'eur', metadata: { client_code: 'CLI-REV' } } }
  });
  await revMem.applyStripeEvent({
    id: 'evt_rev_cs',
    type: 'checkout.session.completed',
    created: 1765536002,
    data: {
      object: {
        id: 'cs_rev_1',
        payment_status: 'paid',
        payment_intent: 'pi_rev_1',
        amount_total: 35000,
        currency: 'eur',
        metadata: { client_code: 'CLI-REV', project_id: 'PRJ-REV', project_name: 'Casale Rev', phase_index: '3' }
      }
    }
  });
  const revSum = await revMem.getClientSummary('CLI-REV');
  assert.equal(revSum.paidCents, 35000);
  assert.equal(revSum.allocations.length, 1);
  assert.equal(revSum.allocations[0].projectId, 'PRJ-REV');
  assert.equal(revSum.allocations[0].phaseIndex, 3);

  // SupabaseStore: rimborso out-of-order (per pi_ooo_sb + ch_ooo_sb) + fallimento transitorio POST pri_transactions non deve cancellare pri_pending_refunds
  await sbStore.applyStripeEvent({
    id: 'evt_sb_ooo_ref',
    type: 'charge.refunded',
    created: 1765536020,
    data: {
      object: {
        id: 'ch_ooo_sb',
        payment_intent: 'pi_ooo_sb',
        amount: 60000,
        amount_refunded: 25000,
        currency: 'eur'
      }
    }
  });
  assert.equal(tables.pri_pending_refunds.length, 1);

  let failNextTxPost = true;
  const sbStoreWithRetry = ledgerLib.createSupabaseLedgerStore({
    url: 'https://example.supabase.co',
    apiKey: 'mock-test-token',
    fetchImpl: async (fullUrl, opts = {}) => {
      const u = new URL(fullUrl);
      const table = u.pathname.replace('/rest/v1/', '');
      const method = (opts.method || 'GET').toUpperCase();
      if (table === 'pri_transactions' && method === 'POST' && failNextTxPost) {
        failNextTxPost = false;
        return { ok: false, status: 503, async text() { return 'Transient DB error'; } };
      }
      return mockFetch(fullUrl, opts);
    }
  });

  const payEvtSbOoo = {
    id: 'evt_sb_ooo_pay',
    type: 'invoice.paid',
    created: 1765536025,
    data: {
      object: {
        id: 'in_ooo_sb',
        payment_intent: null,
        charge: 'ch_ooo_sb',
        amount_paid: 60000,
        currency: 'eur',
        metadata: { client_code: 'CLI-SB-OOO', project_id: 'PRJ-OOO', project_name: 'Progetto OOO' }
      }
    }
  };

  // Primo tentativo fallisce su POST pri_transactions -> pri_pending_refunds deve rimanere intatto!
  await assert.rejects(() => sbStoreWithRetry.applyStripeEvent(payEvtSbOoo), /Supabase REST 503/);
  assert.equal(tables.pri_pending_refunds.length, 1);

  // Retry riesce -> applica rimborso da 25.000 cents e pulisce pri_pending_refunds!
  await sbStoreWithRetry.applyStripeEvent(payEvtSbOoo);
  assert.equal(tables.pri_pending_refunds.length, 0);
  const sbOooSum = await sbStoreWithRetry.getClientSummary('CLI-SB-OOO');
  assert.equal(sbOooSum.paidCents, 35000);
  assert.equal(sbOooSum.transactions[0].status, 'partial_refund');
});
