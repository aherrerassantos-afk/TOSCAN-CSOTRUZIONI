import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const projectsLib = require('../lib/pri-projects.js');
const contractLib = require('../lib/pri-investor-contract.js');
const ledgerLib = require('../lib/pri-stripe-ledger.js');
const { createPriFundsHandler } = require('../api/pri-funds.js');
const { createLedgerHandler } = require('../api/pri-ledger.js');
const { createWebhookHandler } = require('../api/stripe-webhook.js');
const { createCantiereMediaHandler } = require('../api/cantiere-media.js');

const TOKEN_SECRET = 'pri_funds_token_secret_2026_test';
const BLOB_TOKEN = 'vercel_blob_rw_test_token_2026';
const NOW_MS = Date.UTC(2026, 11, 14, 15, 0, 0);

function makeReq({ method = 'POST', url = '/api/pri-funds', headers = {}, bodyObj = null } = {}) {
  const raw = bodyObj ? JSON.stringify(bodyObj) : '';
  const stream = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = Object.assign({ host: 'toscancostruzioni.it', origin: 'https://toscancostruzioni.it' }, headers);
  stream.socket = { remoteAddress: '203.0.113.10' };
  return stream;
}

function makeRes() {
  const headers = new Map();
  const chunks = [];
  return {
    statusCode: 200,
    setHeader(k, v) { headers.set(String(k).toLowerCase(), v); },
    getHeader(k) { return headers.get(String(k).toLowerCase()); },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
    },
    buffer() { return Buffer.concat(chunks); },
    text() { return Buffer.concat(chunks).toString('utf8'); },
    json() { return JSON.parse(this.text() || '{}'); }
  };
}

function makeToken(clientCode, ttlSec = 3600) {
  return ledgerLib.signClientToken(clientCode, TOKEN_SECRET, ttlSec, NOW_MS);
}

test('1 dossier PDF reale (Villa Greve in Chianti): catalogo ufficiale e rewrite pulito in vercel.json', () => {
  const projs = projectsLib.getVerifiedProjects();
  assert.equal(projs.length, 1);
  assert.deepEqual(
    projs.map(p => p.dossierUrl),
    ['/dossier/villa-greve-in-chianti.pdf']
  );
  assert.equal(projectsLib.getVerifiedProjectById('via-della-billona-lucca'), null);
  assert.equal(projectsLib.getVerifiedProjectById('hotel-boutique-firenze'), null);

  const vcPath = path.resolve(process.cwd(), 'vercel.json');
  const vc = JSON.parse(fs.readFileSync(vcPath, 'utf8'));
  const rewrites = new Map((vc.rewrites || []).map(r => [r.source, r.destination]));
  assert.equal(rewrites.has('/dossier/via-della-billona-lucca.pdf'), false);
  assert.equal(rewrites.has('/dossier/hotel-boutique-firenze.pdf'), false);
  for (const p of projs) {
    const dest = rewrites.get(p.dossierUrl);
    assert.ok(dest && dest.startsWith('https://kfz8o2drcyghstil.public.blob.vercel-storage.com/dossier/'));
    assert.ok(dest.endsWith('.pdf'));
  }
});

test('createBlobLedgerStore: cifratura AES-256-GCM, optimistic locking if-match 412, anti-tamper e default store selection', async () => {
  const remoteBlobs = new Map();
  let etagSeq = 1;
  let forceFirst412 = false;

  const mockBlobFetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    assert.equal(init.headers.authorization, `Bearer ${BLOB_TOKEN}`);

    if (u.startsWith('https://blob.vercel-storage.com?prefix=')) {
      const entry = remoteBlobs.get('toscan-pri/ledger-state.enc');
      return new Response(JSON.stringify({
        blobs: entry ? [{ pathname: 'toscan-pri/ledger-state.enc', url: 'https://private.blob.vercel-storage.com/ledger.enc', etag: entry.etag }] : []
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (u.startsWith('https://private.blob.vercel-storage.com/ledger.enc')) {
      const entry = remoteBlobs.get('toscan-pri/ledger-state.enc');
      if (!entry) return new Response('Not Found', { status: 404 });
      return new Response(entry.body, { status: 200, headers: { etag: entry.etag } });
    }

    if (u === 'https://blob.vercel-storage.com/toscan-pri/ledger-state.enc' && method === 'PUT') {
      assert.equal(init.headers['x-vercel-blob-access'], 'private');
      const cur = remoteBlobs.get('toscan-pri/ledger-state.enc');
      if (!cur) {
        assert.equal(init.headers['x-allow-overwrite'], '0', 'Prima scrittura a freddo deve impostare x-allow-overwrite: 0');
      } else {
        assert.equal(init.headers['x-allow-overwrite'], '1');
      }
      if (forceFirst412) {
        forceFirst412 = false;
        return new Response('Precondition Failed', { status: 412 });
      }
      if (init.headers['if-match'] && cur && cur.etag !== init.headers['if-match']) {
        return new Response('Precondition Failed', { status: 412 });
      }
      const nextEtag = `"etag-${etagSeq++}"`;
      remoteBlobs.set('toscan-pri/ledger-state.enc', { body: String(init.body || ''), etag: nextEtag });
      return new Response(JSON.stringify({ url: 'https://private.blob.vercel-storage.com/ledger.enc', etag: nextEtag }), { status: 200 });
    }

    throw new Error(`Unexpected Blob URL: ${method} ${u}`);
  };

  const storeA = ledgerLib.createBlobLedgerStore({
    token: BLOB_TOKEN,
    encryptionKey: TOKEN_SECRET,
    fetchImpl: mockBlobFetch
  });

  await storeA.upsertClient('CLI-BLOB-1', { clientName: 'Giulia Conti', email: 'giulia@example.it' });
  const rawStored = remoteBlobs.get('toscan-pri/ledger-state.enc').body;
  assert.equal(typeof rawStored, 'string');
  assert.ok(rawStored.startsWith('v1.'), 'Envelope cifrata deve iniziare con v1.');
  assert.equal(rawStored.split('.').length, 4, 'Envelope v1.<iv>.<tag>.<ct>');
  assert.ok(!rawStored.includes('Giulia Conti'), 'Payload cifrato non deve contenere testo in chiaro');

  // Concorrenza ottimistica: primo PUT riceve 412, ritenta con nuovo etag e riesce
  forceFirst412 = true;
  await storeA.acceptInvestorContract('CLI-BLOB-1', {
    contractVersion: contractLib.CONTRACT_VERSION,
    acceptedAt: '2026-12-14T15:00:00.000Z',
    acceptedIp: '203.0.113.10',
    contractHash: 'a'.repeat(64),
    acceptedByName: 'Giulia Conti',
    acceptedByEmail: 'giulia@example.it'
  });

  // Istanza separata legge gli stessi dati cifrati
  const storeB = ledgerLib.createBlobLedgerStore({
    token: BLOB_TOKEN,
    encryptionKey: TOKEN_SECRET,
    fetchImpl: mockBlobFetch
  });
  const prof = await storeB.getInvestorProfile('CLI-BLOB-1');
  assert.equal(prof.contract.acceptedAt, '2026-12-14T15:00:00.000Z');
  assert.equal(prof.contract.acceptedByName, 'Giulia Conti');
  const summaryB = await storeB.getClientSummary('CLI-BLOB-1');
  assert.equal(summaryB.investorProfile.contract.accepted, true);

  // Manomissione del ciphertext -> fail-closed
  const parts = remoteBlobs.get('toscan-pri/ledger-state.enc').body.split('.');
  parts[3] = Buffer.from('tampered-ciphertext-payload').toString('base64url');
  remoteBlobs.set('toscan-pri/ledger-state.enc', { body: parts.join('.'), etag: '"etag-tampered"' });
  await assert.rejects(() => storeB.getInvestorProfile('CLI-BLOB-1'), /Unsupported state|unable to authenticate|decifrare/i);

  // Blob esistente ma vuoto ("") -> fail-closed 503 (nessun reset silente a store vuoto)
  remoteBlobs.set('toscan-pri/ledger-state.enc', { body: '   ', etag: '"etag-empty"' });
  await assert.rejects(() => storeB.getInvestorProfile('CLI-BLOB-1'), /vuoto|troncato|fail-closed/i);

  // getDefaultLedgerStore sceglie Vercel Blob quando BLOB_READ_WRITE_TOKEN e configurato
  const defaultStore = ledgerLib.getDefaultLedgerStore({
    VERCEL: '1',
    BLOB_READ_WRITE_TOKEN: BLOB_TOKEN,
    PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET
  });
  assert.equal(defaultStore.mode, 'vercel_blob');
});

test('Contratto obbligatorio al 1o investimento (400 CONTRACT_REQUIRED), PDF %PDF-1.4, email copia cliente + interna e Stripe dinamico senza payment_method_types', async () => {
  const store = ledgerLib.createMemoryLedgerStore();
  await store.upsertClient('CLI-INV-1', { clientName: 'Marco Rossi', email: 'marco@rossi.it' });
  const token = makeToken('CLI-INV-1');

  const stripeCalls = [];
  const contractEmails = [];
  const bankEmails = [];
  const boxConfirmEmails = [];

  const mockStripeFetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    const params = init.body ? Object.fromEntries(new URLSearchParams(String(init.body)).entries()) : {};
    stripeCalls.push({ url: u, method, params });

    if (u.endsWith('/v1/customers') && method === 'POST') {
      return new Response(JSON.stringify({ id: 'cus_toscan_001' }), { status: 200 });
    }
    if (u.endsWith('/v1/checkout/sessions') && method === 'POST') {
      const id = params.mode === 'setup' ? 'cs_test_setup_001' : 'cs_test_pay_001';
      return new Response(JSON.stringify({ id, url: `https://checkout.stripe.com/pay/${id}` }), { status: 200 });
    }
    if (u.includes('/v1/checkout/sessions/cs_test_pay_001') && method === 'GET') {
      return new Response(JSON.stringify({
        id: 'cs_test_pay_001',
        mode: 'payment',
        payment_status: 'paid',
        amount_total: 1000000,
        currency: 'eur',
        created: Math.floor(NOW_MS / 1000),
        customer: 'cus_toscan_001',
        payment_intent: 'pi_toscan_001',
        metadata: {
          investorId: 'CLI-INV-1',
          client_code: 'CLI-INV-1',
          projectId: 'villa-greve-chianti',
          projectName: 'Villa Greve in Chianti',
          boxType: 'box_investimento',
          contractVersion: contractLib.CONTRACT_VERSION,
          contractAcceptedAt: new Date(NOW_MS).toISOString()
        }
      }), { status: 200 });
    }
    if (u.includes('/v1/checkout/sessions/cs_test_setup_001') && method === 'GET') {
      return new Response(JSON.stringify({
        id: 'cs_test_setup_001',
        mode: 'setup',
        status: 'complete',
        customer: 'cus_toscan_001',
        metadata: { investorId: 'CLI-INV-1', client_code: 'CLI-INV-1' },
        setup_intent: {
          id: 'seti_001',
          status: 'succeeded',
          payment_method: {
            id: 'pm_card_4242',
            type: 'card',
            card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2029 }
          }
        }
      }), { status: 200 });
    }
    if (u.endsWith('/v1/customers/cus_toscan_001') && method === 'POST') {
      return new Response(JSON.stringify({ id: 'cus_toscan_001' }), { status: 200 });
    }
    if (u.endsWith('/v1/billing_portal/sessions') && method === 'POST') {
      return new Response(JSON.stringify({ id: 'bps_001', url: 'https://billing.stripe.com/session/bps_001' }), { status: 200 });
    }
    if (u === 'https://api.resend.com/emails' && method === 'POST') {
      const jsonBody = init.body ? JSON.parse(String(init.body)) : {};
      boxConfirmEmails.push(jsonBody);
      return new Response(JSON.stringify({ id: `resend_box_${boxConfirmEmails.length}` }), { status: 200 });
    }
    throw new Error(`Unexpected Stripe call: ${method} ${u}`);
  };

  const env = {
    PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
    STRIPE_SECRET_KEY: 'sk_test_toscan_2026',
    STRIPE_WEBHOOK_SECRET: 'whsec_test_toscan_2026',
    RESEND_API_KEY: 're_test_2026'
  };

  const fundsHandler = createPriFundsHandler({
    env,
    store,
    fetchImpl: mockStripeFetch,
    nowMs: () => NOW_MS,
    sendContractEmail: async (contract, pdfBuf) => {
      contractEmails.push({ contract, pdfBuf });
      return { ok: true, emailId: 'email_contract_1' };
    },
    sendBankTransferEmail: async (payload) => {
      bankEmails.push(payload);
      return { ok: true, emailId: 'email_bank_1' };
    }
  });

  // 0) Senza auth -> 401
  const resNoAuth = makeRes();
  await fundsHandler(makeReq({ method: 'GET', url: '/api/pri-funds' }), resNoAuth);
  assert.equal(resNoAuth.statusCode, 401);

  // 1) Senza firma contratto: sia create_checkout sia bank_transfer_request devono fallire 400 CONTRACT_REQUIRED
  const resGateCheckout = makeRes();
  await fundsHandler(makeReq({
    headers: { authorization: `Bearer ${token}` },
    bodyObj: { action: 'create_checkout', projectId: 'villa-greve-chianti', amountEur: 10000 }
  }), resGateCheckout);
  assert.equal(resGateCheckout.statusCode, 400);
  assert.equal(resGateCheckout.json().code, 'CONTRACT_REQUIRED');

  const resGateBank = makeRes();
  await fundsHandler(makeReq({
    headers: { authorization: `Bearer ${token}` },
    bodyObj: { action: 'bank_transfer_request', projectId: 'villa-greve-chianti', amountEur: 10000 }
  }), resGateBank);
  assert.equal(resGateBank.statusCode, 400);
  assert.equal(resGateBank.json().code, 'CONTRACT_REQUIRED');
  assert.equal(stripeCalls.length, 0);

  // 2) Accettazione contratto senza checkbox -> 400 CONTRACT_REQUIRED
  const resBadAccept = makeRes();
  await fundsHandler(makeReq({
    headers: { authorization: `Bearer ${token}` },
    bodyObj: { action: 'accept_contract', accepted: false, fullName: 'Marco Rossi', email: 'marco@rossi.it' }
  }), resBadAccept);
  assert.equal(resBadAccept.statusCode, 400);
  assert.equal(resBadAccept.json().code, 'CONTRACT_REQUIRED');

  // 3) Accettazione contratto valida -> hash SHA-256 + PDF %PDF-1.4 + invio copia email
  const resAccept = makeRes();
  await fundsHandler(makeReq({
    headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '198.51.100.77' },
    bodyObj: { action: 'accept_contract', accepted: true, fullName: 'Marco Rossi', email: 'marco@rossi.it' }
  }), resAccept);
  assert.equal(resAccept.statusCode, 200);
  const acceptJson = resAccept.json();
  assert.equal(acceptJson.ok, true);
  assert.equal(acceptJson.emailSent, true);
  assert.equal(acceptJson.contract.contractVersion, contractLib.CONTRACT_VERSION);
  assert.match(acceptJson.contract.contractHash, /^[a-f0-9]{64}$/);
  assert.equal(acceptJson.contract.acceptedByName, 'Marco Rossi');
  assert.equal(acceptJson.contract.acceptedByEmail, 'marco@rossi.it');
  assert.equal(contractEmails.length, 1);
  assert.ok(contractEmails[0].pdfBuf.subarray(0, 8).toString('utf8').startsWith('%PDF-1.4'));

  // 4) Download PDF firmato via GET ?action=contract_pdf
  const resPdf = makeRes();
  await fundsHandler(makeReq({
    method: 'GET',
    url: '/api/pri-funds?action=contract_pdf',
    headers: { authorization: `Bearer ${token}` }
  }), resPdf);
  assert.equal(resPdf.statusCode, 200);
  assert.equal(resPdf.getHeader('content-type'), 'application/pdf');
  assert.ok(resPdf.text().startsWith('%PDF-1.4'));

  // 4b) Ri-accettazione contratto bloccata 409 CONTRACT_ALREADY_ACCEPTED (immutabile dopo la prima firma) + login email intatta
  const resReAccept = makeRes();
  await fundsHandler(makeReq({
    headers: { authorization: `Bearer ${token}` },
    bodyObj: { action: 'accept_contract', accepted: true, fullName: 'Altro Nome', email: 'altro@evil.it' }
  }), resReAccept);
  assert.equal(resReAccept.statusCode, 409);
  assert.equal(resReAccept.json().code, 'CONTRACT_ALREADY_ACCEPTED');
  const profAfterReAccept = await store.getInvestorProfile('CLI-INV-1');
  assert.equal(profAfterReAccept.email, 'marco@rossi.it');

  // 5) Collega metodo predefinito (mode: setup senza forzare payment_method_types)
  const resSetup = makeRes();
  await fundsHandler(makeReq({
    headers: { authorization: `Bearer ${token}` },
    bodyObj: { action: 'setup_payment_method' }
  }), resSetup);
  assert.equal(resSetup.statusCode, 200);
  const setupCall = stripeCalls.find(c => c.url.endsWith('/v1/checkout/sessions') && c.params.mode === 'setup');
  assert.ok(setupCall, 'Deve invocare Stripe Checkout in mode=setup');
  assert.equal(setupCall.params['payment_method_types[0]'], undefined, 'setup_payment_method non deve forzare payment_method_types');
  assert.equal(setupCall.params.payment_method_types, undefined);

  // Completa confirm_setup_session via POST -> salva defaultPaymentMethod, blocca IDOR e blocca mode !== 'setup'
  const otherToken = makeToken('CLI-OTHER');
  const resSetupIdor = makeRes();
  await fundsHandler(makeReq({
    headers: { authorization: `Bearer ${otherToken}` },
    bodyObj: { action: 'confirm_setup_session', setupSessionId: 'cs_test_setup_001' }
  }), resSetupIdor);
  assert.equal(resSetupIdor.statusCode, 403);
  assert.equal(resSetupIdor.json().code, 'FORBIDDEN_SESSION_SCOPE');

  const resSetupWrongMode = makeRes();
  await fundsHandler(makeReq({
    headers: { authorization: `Bearer ${token}` },
    bodyObj: { action: 'confirm_setup_session', setupSessionId: 'cs_test_pay_001' }
  }), resSetupWrongMode);
  assert.equal(resSetupWrongMode.statusCode, 400);
  assert.equal(resSetupWrongMode.json().code, 'INVALID_SETUP_SESSION_MODE');

  const resSetupDone = makeRes();
  await fundsHandler(makeReq({
    headers: { authorization: `Bearer ${token}` },
    bodyObj: { action: 'confirm_setup_session', setupSessionId: 'cs_test_setup_001' }
  }), resSetupDone);
  assert.equal(resSetupDone.statusCode, 200);
  assert.equal(resSetupDone.json().completed, true);
  assert.equal(resSetupDone.json().defaultPaymentMethod.brand, 'VISA');
  assert.equal(resSetupDone.json().defaultPaymentMethod.last4, '4242');

  // Portal gestione metodo salvato
  const resPortal = makeRes();
  await fundsHandler(makeReq({
    headers: { authorization: `Bearer ${token}` },
    bodyObj: { action: 'payment_portal' }
  }), resPortal);
  assert.equal(resPortal.statusCode, 200);
  assert.equal(resPortal.json().url, 'https://billing.stripe.com/session/bps_001');

  // 6) Aggiungi fondi -> create_checkout: tutti i metodi EUR (Apple Pay, Google Pay, Link, Carta, SEPA -> NO payment_method_types!) + customer + metadata
  const resCheckout = makeRes();
  await fundsHandler(makeReq({
    headers: { authorization: `Bearer ${token}` },
    bodyObj: { action: 'create_checkout', projectId: 'villa-greve-chianti', amountEur: 10000 }
  }), resCheckout);
  assert.equal(resCheckout.statusCode, 200);
  const payCall = stripeCalls.find(c => c.url.endsWith('/v1/checkout/sessions') && c.params.mode === 'payment');
  assert.ok(payCall);
  assert.equal(payCall.params.customer, 'cus_toscan_001');
  assert.equal(payCall.params['line_items[0][price_data][currency]'], 'eur');
  assert.equal(payCall.params['line_items[0][price_data][unit_amount]'], '1000000');
  assert.equal(payCall.params['metadata[investorId]'], 'CLI-INV-1');
  assert.equal(payCall.params['metadata[projectId]'], 'villa-greve-chianti');
  assert.equal(payCall.params['metadata[boxType]'], 'box_investimento');
  assert.equal(payCall.params['metadata[contractVersion]'], contractLib.CONTRACT_VERSION);
  assert.equal(payCall.params['payment_method_types'], undefined, 'NON forzare payment_method_types');
  assert.equal(payCall.params['payment_method_types[0]'], undefined, 'NON forzare payment_method_types[0]');

  // 7) Richiesta coordinate Bonifico bancario (dopo firma, nessun IBAN inventato)
  const resBankOk = makeRes();
  await fundsHandler(makeReq({
    headers: { authorization: `Bearer ${token}` },
    bodyObj: { action: 'bank_transfer_request', projectId: 'villa-greve-chianti', amountEur: 5000 }
  }), resBankOk);
  assert.equal(resBankOk.statusCode, 200);
  assert.equal(bankEmails.length, 1);
  assert.equal(bankEmails[0].project.projectId, 'villa-greve-chianti');
  assert.equal(bankEmails[0].amountEur, 5000);

  // 8) Verifica session_id via GET /api/pri-ledger -> registra Box +12 mesi e invia conferma
  const ledgerHandler = createLedgerHandler({
    env,
    store,
    fetchImpl: mockStripeFetch,
    nowMs: () => NOW_MS
  });

  // Anti-IDOR session_id su altro investitore -> 403
  const resLedgerIdor = makeRes();
  await ledgerHandler(makeReq({
    method: 'GET',
    url: '/api/pri-ledger?session_id=cs_test_pay_001',
    headers: { authorization: `Bearer ${otherToken}` }
  }), resLedgerIdor);
  assert.equal(resLedgerIdor.statusCode, 403);

  const resLedgerPaid = makeRes();
  await ledgerHandler(makeReq({
    method: 'GET',
    url: '/api/pri-ledger?session_id=cs_test_pay_001',
    headers: { authorization: `Bearer ${token}` }
  }), resLedgerPaid);
  assert.equal(resLedgerPaid.statusCode, 200);
  const ledgerJson = resLedgerPaid.json();
  assert.equal(ledgerJson.investmentBoxes.length, 1);
  assert.equal(ledgerJson.investmentBoxes[0].projectId, 'villa-greve-chianti');
  assert.equal(ledgerJson.investmentBoxes[0].capitalCents, 1000000);
  assert.equal(boxConfirmEmails.length, 1);

  // Arriva poi anche il webhook Stripe sullo stesso checkout/payment_intent -> NON deve inviare una seconda email
  const whHandler = createWebhookHandler({ env, store, fetchImpl: mockStripeFetch, nowSeconds: () => Math.floor(NOW_MS / 1000) });
  const whPayload = JSON.stringify({
    id: 'evt_checkout_dedup_1',
    type: 'checkout.session.completed',
    created: Math.floor(NOW_MS / 1000),
    data: {
      object: {
        id: 'cs_test_pay_001',
        payment_status: 'paid',
        amount_total: 1000000,
        currency: 'eur',
        created: Math.floor(NOW_MS / 1000),
        customer: 'cus_toscan_001',
        payment_intent: 'pi_toscan_001',
        metadata: {
          investorId: 'CLI-INV-1',
          client_code: 'CLI-INV-1',
          projectId: 'villa-greve-chianti',
          projectName: 'Villa Greve in Chianti',
          boxType: 'box_investimento'
        }
      }
    }
  });
  const tsSec = Math.floor(NOW_MS / 1000);
  const sig = crypto.createHmac('sha256', env.STRIPE_WEBHOOK_SECRET).update(`${tsSec}.${whPayload}`, 'utf8').digest('hex');
  const whReq = makeReq({
    method: 'POST',
    url: '/api/stripe-webhook',
    headers: { 'stripe-signature': `t=${tsSec},v1=${sig}` }
  });
  whReq.rawBody = whPayload;
  const whRes = makeRes();
  await whHandler(whReq, whRes);
  assert.equal(whRes.statusCode, 200);
  assert.equal(boxConfirmEmails.length, 1, 'Nessuna doppia email conferma tra session_id e stripe-webhook');
});

test('Acquisti illimitati su progetto aperto + SOLD OUT automatico al raggiungimento fundingCapEur (409) + Admin', async () => {
  const store = ledgerLib.createMemoryLedgerStore();
  await store.upsertClient('CLI-OPEN', { clientName: 'Investor Open', email: 'open@example.it' });
  await store.acceptInvestorContract('CLI-OPEN', {
    contractVersion: contractLib.CONTRACT_VERSION,
    acceptedAt: '2026-12-14T10:00:00.000Z',
    acceptedIp: '203.0.113.10',
    contractHash: 'b'.repeat(64),
    acceptedByName: 'Investor Open',
    acceptedByEmail: 'open@example.it'
  });

  const adminToken = makeToken('DEV-ADMIN');
  const clientToken = makeToken('CLI-OPEN');

  const env = {
    PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
    PRI_DEVELOPER_CLIENT_CODE: 'DEV-ADMIN',
    STRIPE_SECRET_KEY: 'sk_test_soldout',
    RESEND_API_KEY: 're_test_soldout'
  };

  let checkoutCounter = 0;
  const mockStripeFetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/v1/customers')) {
      return new Response(JSON.stringify({ id: 'cus_open_1' }), { status: 200 });
    }
    if (u.endsWith('/v1/checkout/sessions')) {
      checkoutCounter += 1;
      return new Response(JSON.stringify({ id: `cs_test_${checkoutCounter}`, url: `https://checkout.stripe.com/pay/cs_${checkoutCounter}` }), { status: 200 });
    }
    throw new Error(`Unexpected ${u}`);
  };

  const handler = createPriFundsHandler({
    env,
    store,
    fetchImpl: mockStripeFetch,
    nowMs: () => NOW_MS
  });

  // Default: Villa Greve in Chianti è illimitato (fundingCapEur: null, isSoldOut: false) -> acquisti multipli consentiti
  for (let i = 0; i < 3; i++) {
    const r = makeRes();
    await handler(makeReq({
      headers: { authorization: `Bearer ${clientToken}` },
      bodyObj: { action: 'create_checkout', projectId: 'villa-greve-chianti', amountEur: 5000 }
    }), r);
    assert.equal(r.statusCode, 200);
  }

  // Non-admin NON puo aggiornare tetti o Sold Out -> 403
  const rNonAdmin = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${clientToken}` },
    bodyObj: { action: 'admin_update_project', projectId: 'villa-greve-chianti', fundingCapEur: 10000 }
  }), rNonAdmin);
  assert.equal(rNonAdmin.statusCode, 403);
  assert.equal(rNonAdmin.json().code, 'FORBIDDEN_ADMIN_ONLY');

  // Registriamo 2 box per totale 15.000 EUR su Villa Greve in Chianti
  await store.upsertBox('CLI-OPEN', {
    boxId: 'BOX-CAP-1',
    projectId: 'villa-greve-chianti',
    capitalCents: 1000000,
    status: 'MATURING'
  });
  await store.upsertBox('CLI-OPEN', {
    boxId: 'BOX-CAP-2',
    projectId: 'villa-greve-chianti',
    capitalCents: 500000,
    status: 'MATURING'
  });

  // Admin imposta fundingCapEur: 15000 su Villa Greve -> scatta SOLD OUT automatico!
  const rAdminCap = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${adminToken}` },
    bodyObj: { action: 'admin_update_project', projectId: 'villa-greve-chianti', fundingCapEur: 15000, manualSoldOut: false }
  }), rAdminCap);
  assert.equal(rAdminCap.statusCode, 200);
  const villaAfter = rAdminCap.json().projects.find(p => p.projectId === 'villa-greve-chianti');
  assert.equal(villaAfter.raisedEur, 15000);
  assert.equal(villaAfter.fundingCapEur, 15000);
  assert.equal(villaAfter.isSoldOut, true);

  // Tentativo investimento su Villa Greve (SOLD OUT) -> bloccato 409 PROJECT_SOLD_OUT
  const rSoldOut = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${clientToken}` },
    bodyObj: { action: 'create_checkout', projectId: 'villa-greve-chianti', amountEur: 2000 }
  }), rSoldOut);
  assert.equal(rSoldOut.statusCode, 409);
  assert.equal(rSoldOut.json().code, 'PROJECT_SOLD_OUT');

  // Reinvestimento su progetto SOLD OUT -> bloccato 409 PROJECT_SOLD_OUT
  await store.upsertBox('CLI-OPEN', {
    boxId: 'BOX-REOPENED-CAP',
    projectId: 'villa-greve-chianti',
    capitalCents: 400000,
    status: 'REOPENED',
    closedAt: '2025-01-01T10:00:00.000Z',
    reopenAt: '2026-01-01T10:00:00.000Z'
  });
  const rReinvestSoldOut = await store.reinvestBox({
    clientCode: 'CLI-OPEN',
    boxId: 'BOX-REOPENED-CAP',
    targetProjectId: 'villa-greve-chianti',
    nowDate: new Date(NOW_MS)
  });
  assert.equal(rReinvestSoldOut.ok, false);
  assert.equal(rReinvestSoldOut.status, 409);
  assert.equal(rReinvestSoldOut.code, 'PROJECT_SOLD_OUT');

  // Tetto parziale su Villa Greve (raccolto 19.000 -> tetto 25.000 -> +7.000 bloccato 409 PROJECT_CAP_EXCEEDED, +5.000 ok)
  await handler(makeReq({
    headers: { authorization: `Bearer ${adminToken}` },
    bodyObj: { action: 'admin_update_project', projectId: 'villa-greve-chianti', fundingCapEur: 25000, manualSoldOut: false }
  }), makeRes());
  const rCapExceeded = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${clientToken}` },
    bodyObj: { action: 'create_checkout', projectId: 'villa-greve-chianti', amountEur: 7000 }
  }), rCapExceeded);
  assert.equal(rCapExceeded.statusCode, 409);
  assert.equal(rCapExceeded.json().code, 'PROJECT_CAP_EXCEEDED');

  const rChiantiOk = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${clientToken}` },
    bodyObj: { action: 'create_checkout', projectId: 'villa-greve-chianti', amountEur: 5000 }
  }), rChiantiOk);
  assert.equal(rChiantiOk.statusCode, 200);

  // Admin azzera il tetto (illimitato) -> Villa Greve torna subito aperta
  const rAdminReset = makeRes();
  await handler(makeReq({
    headers: { authorization: `Bearer ${adminToken}` },
    bodyObj: { action: 'admin_update_project', projectId: 'villa-greve-chianti', fundingCapEur: null, manualSoldOut: false }
  }), rAdminReset);
  assert.equal(rAdminReset.statusCode, 200);
  assert.equal(rAdminReset.json().project.isSoldOut, false);
});

test('SupabaseStore e cantiere-media payload guard: contract/stripe/projectConfigs coerenti e risposta HTTP 200 malformata bloccata 502', async () => {
  const sbState = {
    clients: [{ client_code: 'CLI-SB-1', client_name: 'Sofia Neri', email: 'login@sofia.it', total_budget_cents: 0, total_portfolio_cents: 0 }],
    projects: [],
    txs: [{ tx_key: 'pi:pi_sb_1', client_code: 'CLI-SB-1', project_id: 'villa-greve-chianti', project_name: 'Villa Greve in Chianti', currency: 'eur', gross_cents: 500000, refunded_cents: 0, occurred_at: '2026-10-01T10:00:00.000Z', confirmation_email_sent_at: null }],
    boxes: [{ box_id: 'BOX-SB-1', client_code: 'CLI-SB-1', project_id: 'villa-greve-chianti', capital_cents: 500000, status: 'MATURING', closed_at: '2026-10-01T10:00:00.000Z', reopen_at: '2027-10-01T10:00:00.000Z', payment_trace: 'pi_sb_1', source_tx_key: 'pi:pi_sb_1' }],
    configs: [],
    failConfigsQuery: false
  };

  const mockSbFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const table = u.pathname.replace('/rest/v1/', '');
    const method = String(init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : null;

    if (table === 'pri_clients' && method === 'GET') {
      return new Response(JSON.stringify(sbState.clients), { status: 200 });
    }
    if (table === 'pri_clients' && method === 'POST') {
      return new Response(JSON.stringify(sbState.clients), { status: 200 });
    }
    if (table === 'pri_clients' && method === 'PATCH') {
      const c = sbState.clients[0];
      if (u.searchParams.get('contract_accepted_at') === 'is.null' && c.contract_accepted_at) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      Object.assign(c, body);
      return new Response(JSON.stringify([c]), { status: 200 });
    }
    if (table === 'pri_projects') return new Response(JSON.stringify(sbState.projects), { status: 200 });
    if (table === 'pri_transactions' && method === 'GET') return new Response(JSON.stringify(sbState.txs), { status: 200 });
    if (table === 'pri_transactions' && method === 'PATCH') {
      const inRaw = u.searchParams.get('tx_key') || '';
      const matched = sbState.txs.filter(t => inRaw.includes(t.tx_key) && (!u.searchParams.get('confirmation_email_sent_at') || t.confirmation_email_sent_at === null));
      for (const t of matched) {
        t.confirmation_email_sent_at = body.confirmation_email_sent_at || null;
      }
      return new Response(JSON.stringify(matched.map(t => ({ tx_key: t.tx_key }))), { status: 200 });
    }
    if (table === 'pri_investment_boxes') return new Response(JSON.stringify(sbState.boxes), { status: 200 });
    if (table === 'pri_project_configs' && method === 'GET') {
      if (sbState.failConfigsQuery) return new Response('Internal DB Error', { status: 500 });
      return new Response(JSON.stringify(sbState.configs), { status: 200 });
    }
    if (table === 'pri_project_configs' && method === 'POST') {
      const idx = sbState.configs.findIndex(x => x.project_id === body.project_id);
      if (idx >= 0) sbState.configs[idx] = body;
      else sbState.configs.push(body);
      return new Response(JSON.stringify([body]), { status: 200 });
    }
    throw new Error(`Unexpected SB ${method} ${table}`);
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockSbFetch;
  try {
    const sbStore = ledgerLib.createSupabaseLedgerStore({ url: 'https://sb.supabase.co', apiKey: 'sb_service_key' });
    await sbStore.acceptInvestorContract('CLI-SB-1', {
      contractVersion: contractLib.CONTRACT_VERSION,
      acceptedAt: '2026-12-14T15:00:00.000Z',
      acceptedIp: '203.0.113.10',
      contractHash: 'd'.repeat(64),
      acceptedByName: 'Sofia Neri',
      acceptedByEmail: 'contract-copy@sofia.it'
    });
    // Login email originale preservata!
    assert.equal(sbState.clients[0].email, 'login@sofia.it');

    const cfgUp = await sbStore.updateProjectFundingConfig('villa-greve-chianti', { fundingCapEur: 5000, manualSoldOut: false });
    assert.equal(cfgUp.ok, true);
    assert.equal(cfgUp.project.isSoldOut, true);

    const summary = await sbStore.getClientSummary('CLI-SB-1');
    assert.equal(summary.investorProfile.contract.accepted, true);
    assert.equal(summary.verifiedProjects.find(p => p.projectId === 'villa-greve-chianti').isSoldOut, true);

    // claimConfirmationEmail deve matchare tx_key='pi:pi_sb_1' anche con chiave grezza 'pi_sb_1' e bloccare la seconda chiamata
    const c1 = await sbStore.claimConfirmationEmail(['pi_sb_1', 'cs_sb_1'], '2026-12-14T15:10:00.000Z');
    assert.equal(c1.claimed, true);
    const c2 = await sbStore.claimConfirmationEmail(['pi:pi_sb_1'], '2026-12-14T15:11:00.000Z');
    assert.equal(c2.claimed, false);

    // Errore su pri_project_configs -> fail-closed (non maschera SOLD OUT!)
    sbState.failConfigsQuery = true;
    await assert.rejects(() => sbStore.getProjectFundingStates(), /Supabase GET|500/i);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // pri-funds: errore 500 interno mascherato (nessun leak dettagli DB/stack al client)
  const leakyStore = Object.assign(ledgerLib.createMemoryLedgerStore(), {
    async getClientSummary() {
      throw new Error('POSTGRES_INTERNAL_CREDENTIAL_LEAK_XYZ');
    }
  });
  const leakyHandler = createPriFundsHandler({
    env: { PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET },
    store: leakyStore,
    nowMs: () => NOW_MS
  });
  const resLeaky = makeRes();
  await leakyHandler(makeReq({ method: 'GET', url: '/api/pri-funds', headers: { authorization: `Bearer ${makeToken('CLI-LEAK')}` } }), resLeaky);
  assert.equal(resLeaky.statusCode, 500);
  assert.equal(resLeaky.json().error, 'Errore interno servizio fondi');
  assert.ok(!resLeaky.text().includes('POSTGRES_INTERNAL_CREDENTIAL_LEAK_XYZ'));

  // cantiere-media: HTTP 200 con { ok: false, error: 'DB down' } deve rispondere 502 INVALID_UPSTREAM_JSON
  const mediaToken = makeToken('CLI-BAD-200');
  const badMediaHandler = createCantiereMediaHandler({
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      SMARTSBOOKINGS_API_URL: 'https://smartsbookings.com',
      TOSCAN_CANTIERE_SYNC_SECRET: 'sync_ok'
    },
    nowMs: () => NOW_MS,
    fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: 'DB down' }), { status: 200 })
  });
  const resBad200 = makeRes();
  await badMediaHandler(makeReq({ method: 'GET', url: '/api/cantiere-media', headers: { authorization: `Bearer ${mediaToken}` } }), resBad200);
  assert.equal(resBad200.statusCode, 502);
  assert.equal(resBad200.json().code, 'INVALID_UPSTREAM_JSON');
});

test('cantiere-media usa TOSCAN_CANTIERE_SYNC_SECRET verso SmartsBookings e restituisce stato sano con 0 foto', async () => {
  const token = makeToken('CLI-MEDIA-SYNC');
  const seenAuth = [];
  const handler = createCantiereMediaHandler({
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      SMARTSBOOKINGS_API_URL: 'https://smartsbookings.com',
      TOSCAN_CANTIERE_SYNC_SECRET: 'toscan_dedicated_sync_secret_2026',
      INTERPROJECT_SYNC_SECRET: 'old_mismatched_secret'
    },
    nowMs: () => NOW_MS,
    fetchImpl: async (url, init = {}) => {
      seenAuth.push(init.headers && init.headers['x-interproject-secret']);
      return new Response(JSON.stringify({ ok: true, projects: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });

  const res = makeRes();
  await handler(makeReq({
    method: 'GET',
    url: '/api/cantiere-media',
    headers: { authorization: `Bearer ${token}` }
  }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().projects, []);
  assert.equal(seenAuth[0], 'toscan_dedicated_sync_secret_2026');
});

test('Red Team regression guard: retry di checkout.session.completed unpaid non invia mail, Stripe 200 HTML -> 502 STRIPE_INVALID_RESPONSE e PDF NFKD', async () => {
  // 1) stripe-webhook: retry su checkout.session.completed unpaid non deve bruciare claim né inviare mail
  const store = ledgerLib.createMemoryLedgerStore();
  await store.upsertClient('CLI-SEPA', { clientName: 'Marco Verdi', email: 'marco@verdi.it' });
  const whSecret = 'whsec_test_sepa_retry_2026';
  const sentUrls = [];
  const wh = createWebhookHandler({
    store,
    env: {
      STRIPE_WEBHOOK_SECRET: whSecret,
      RESEND_API_KEY: 're_test_sepa_key',
      EMAIL_FROM: 'Toscan Costruzioni <noreply@bluearroyo.it>'
    },
    nowSeconds: () => Math.floor(NOW_MS / 1000),
    fetchImpl: async (url) => {
      sentUrls.push(String(url));
      return new Response(JSON.stringify({ id: 'em_sepa_1' }), { status: 201 });
    }
  });
  const unpaidEvt = JSON.stringify({
    id: 'evt_sepa_unpaid_1',
    type: 'checkout.session.completed',
    created: Math.floor(NOW_MS / 1000),
    data: {
      object: {
        id: 'cs_sepa_1',
        payment_status: 'unpaid',
        payment_intent: 'pi_sepa_1',
        amount_total: 500000,
        currency: 'eur',
        metadata: {
          client_code: 'CLI-SEPA',
          project_id: 'villa-greve-chianti',
          project_name: 'Villa Greve in Chianti',
          boxType: 'box_investimento'
        }
      }
    }
  });
  const sig = `t=${Math.floor(NOW_MS / 1000)},v1=${crypto.createHmac('sha256', whSecret).update(`${Math.floor(NOW_MS / 1000)}.${unpaidEvt}`).digest('hex')}`;
  for (let i = 0; i < 2; i++) {
    const r = makeRes();
    const req = makeReq({ method: 'POST', url: '/api/stripe-webhook', headers: { 'stripe-signature': sig } });
    req.rawBody = unpaidEvt;
    await wh(req, r);
    assert.equal(r.statusCode, 200);
  }
  assert.equal(sentUrls.length, 0, 'Retry su checkout.session.completed unpaid non deve mai inviare email');

  // Quando arriva checkout.session.async_payment_succeeded, l'email di conferma parte correttamente
  const asyncPaidEvt = JSON.stringify({
    id: 'evt_sepa_paid_1',
    type: 'checkout.session.async_payment_succeeded',
    created: Math.floor(NOW_MS / 1000) + 10,
    data: {
      object: {
        id: 'cs_sepa_1',
        payment_status: 'paid',
        payment_intent: 'pi_sepa_1',
        amount_total: 500000,
        currency: 'eur',
        metadata: {
          client_code: 'CLI-SEPA',
          project_id: 'villa-greve-chianti',
          project_name: 'Villa Greve in Chianti',
          boxType: 'box_investimento'
        }
      }
    }
  });
  const sigPaid = `t=${Math.floor(NOW_MS / 1000)},v1=${crypto.createHmac('sha256', whSecret).update(`${Math.floor(NOW_MS / 1000)}.${asyncPaidEvt}`).digest('hex')}`;
  const rPaid = makeRes();
  const reqPaid = makeReq({ method: 'POST', url: '/api/stripe-webhook', headers: { 'stripe-signature': sigPaid } });
  reqPaid.rawBody = asyncPaidEvt;
  await wh(reqPaid, rPaid);
  assert.equal(rPaid.statusCode, 200);
  assert.equal(sentUrls.length, 1);

  // 2) pri-funds: risposta Stripe 200 HTML non-JSON -> 502 STRIPE_INVALID_RESPONSE
  await store.acceptInvestorContract('CLI-SEPA', {
    contractVersion: contractLib.CONTRACT_VERSION,
    acceptedAt: new Date(NOW_MS).toISOString(),
    acceptedIp: '203.0.113.10',
    contractHash: 'a'.repeat(64),
    acceptedByName: 'Łukasz Żółć',
    acceptedByEmail: 'marco@verdi.it'
  });
  const fundsHtmlHandler = createPriFundsHandler({
    env: { PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET, STRIPE_SECRET_KEY: 'sk_test_mock' },
    store,
    nowMs: () => NOW_MS,
    fetchImpl: async () => new Response('<html>Bad Proxy</html>', { status: 200, headers: { 'content-type': 'text/html' } })
  });
  const rBadStripe = makeRes();
  await fundsHtmlHandler(makeReq({
    headers: { authorization: `Bearer ${makeToken('CLI-SEPA')}` },
    bodyObj: { action: 'create_checkout', projectId: 'villa-greve-chianti', amountEur: 5000 }
  }), rBadStripe);
  assert.equal(rBadStripe.statusCode, 502);
  assert.equal(rBadStripe.json().code, 'STRIPE_INVALID_RESPONSE');

  // 3) Contratto PDF: traslitterazione diacritici internazionali (Łukasz Żółć -> Lukasz Z\363lc in WinAnsi)
  const pdfBuf = contractLib.buildSignedContractPdfBuffer({
    clientCode: 'CLI-SEPA',
    acceptedByName: 'Łukasz Żółć',
    acceptedByEmail: 'marco@verdi.it',
    acceptedAt: new Date(NOW_MS).toISOString(),
    contractHash: 'a'.repeat(64)
  });
  assert.ok(pdfBuf.toString('latin1').includes('Lukasz Z\\363lc'));
});
