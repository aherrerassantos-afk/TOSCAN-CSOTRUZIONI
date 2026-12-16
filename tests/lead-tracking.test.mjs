import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const leadHandlerMod = require('../api/lead.js');
const {
  createLeadHandler,
  createMemoryRateLimiter,
  DEFAULT_HOLDING_LEAD_INTAKE_URL
} = leadHandlerMod;

function makeReq({ method = 'POST', url = '/api/lead', headers = {}, rawBody = '', body = undefined, remoteAddress = '198.51.100.42' } = {}) {
  const stream = Readable.from(rawBody ? [Buffer.from(rawBody, 'utf8')] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  stream.socket = { remoteAddress };
  if (body !== undefined) stream.body = body;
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

test('api/lead.js: directory api/*.js ha al massimo 12 file', () => {
  const apiJsFiles = fs.readdirSync(path.join(ROOT, 'api')).filter(f => f.endsWith('.js'));
  assert.ok(apiJsFiles.includes('lead.js'), 'api/lead.js deve esistere');
  assert.ok(apiJsFiles.length <= 12, `Troppi file in api/: ${apiJsFiles.length} > 12`);
});

test('api/lead.js: rifiuta metodi diversi da POST con 405 e header sicurezza', async () => {
  const handler = createLeadHandler({
    env: { INTERPROJECT_SYNC_SECRET: 'secret_test_123456' },
    rateLimiter: createMemoryRateLimiter()
  });
  const res = makeRes();
  await handler(makeReq({ method: 'GET' }), res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.getHeader('allow'), 'POST');
  assert.equal(res.getHeader('cache-control'), 'no-store');
  assert.equal(res.getHeader('x-robots-tag'), 'noindex, nofollow');
});

test('api/lead.js: rifiuta origine esterna non autorizzata con 403', async () => {
  const handler = createLeadHandler({
    env: { INTERPROJECT_SYNC_SECRET: 'secret_test_123456' },
    rateLimiter: createMemoryRateLimiter()
  });
  const res = makeRes();
  await handler(makeReq({
    headers: { host: 'toscancostruzioni.it', origin: 'https://evil.example.com' },
    rawBody: JSON.stringify({ name: 'Mario Rossi', phone: '+393331234567' })
  }), res);
  assert.equal(res.statusCode, 403);
});

test('api/lead.js: fail-closed 503 senza INTERPROJECT_SYNC_SECRET senza chiamare fetch', async () => {
  let fetched = false;
  const handler = createLeadHandler({
    env: {},
    rateLimiter: createMemoryRateLimiter(),
    fetchImpl: async () => {
      fetched = true;
      throw new Error('Non dovrebbe chiamare fetch');
    }
  });
  const res = makeRes();
  await handler(makeReq({
    rawBody: JSON.stringify({ nome: 'Mario Rossi', telefono: '+39 333 1234567', project: 'Hotel Firenze' })
  }), res);
  assert.equal(res.statusCode, 503);
  assert.equal(fetched, false);
  assert.equal(res.json().code, 'MISSING_INTERPROJECT_SECRET');
});

test('api/lead.js: valida name/nome, email/phone e blocca payload invalidi o troppo grandi', async () => {
  const handler = createLeadHandler({
    env: { INTERPROJECT_SYNC_SECRET: 'secret_test_123456' },
    rateLimiter: createMemoryRateLimiter(),
    fetchImpl: async () => { throw new Error('Non dovrebbe chiamare fetch'); }
  });

  const cases = [
    { rawBody: 'not-json', expected: 400 },
    { rawBody: JSON.stringify([]), expected: 400 },
    { rawBody: JSON.stringify({ name: 'A', phone: '+393331234567' }), expected: 400 },
    { rawBody: JSON.stringify({ name: 'Mario Rossi' }), expected: 400 },
    { rawBody: JSON.stringify({ name: 'Mario Rossi', email: 'bad..email@example.com' }), expected: 400 },
    { rawBody: JSON.stringify({ name: 'Mario Rossi', phone: '123' }), expected: 400 },
    { rawBody: JSON.stringify({ name: 'Mario Rossi', email: 'mario@example.com', note: 'x'.repeat(35000) }), expected: 413 }
  ];

  for (const c of cases) {
    const res = makeRes();
    await handler(makeReq({ rawBody: c.rawBody }), res);
    assert.equal(res.statusCode, c.expected, `Caso fallito per body ${c.rawBody.slice(0, 50)}`);
  }
});

test('api/lead.js: honeypot anti-bot blocca inoltro silenziosamente senza chiamare Holding', async () => {
  let fetched = false;
  const handler = createLeadHandler({
    env: { INTERPROJECT_SYNC_SECRET: 'secret_test_123456' },
    rateLimiter: createMemoryRateLimiter(),
    fetchImpl: async () => {
      fetched = true;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
  });
  const res = makeRes();
  await handler(makeReq({
    rawBody: JSON.stringify({
      name: 'Bot Spam',
      email: 'bot@example.com',
      website: 'https://spam.example.com'
    })
  }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().filtered, true);
  assert.equal(fetched, false);
});

test('api/lead.js: rate limit per IP restituisce 429 con Retry-After', async () => {
  const handler = createLeadHandler({
    env: { INTERPROJECT_SYNC_SECRET: 'secret_test_123456' },
    rateLimiter: createMemoryRateLimiter({ maxPerWindow: 2, windowMs: 60000 }),
    nowMs: () => 1765536000000,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, leadId: 'LEAD-1' })
    })
  });
  const body = JSON.stringify({ name: 'Mario Rossi', phone: '+393331234567' });
  const r1 = makeRes(); await handler(makeReq({ rawBody: body }), r1); assert.equal(r1.statusCode, 200);
  const r2 = makeRes(); await handler(makeReq({ rawBody: body }), r2); assert.equal(r2.statusCode, 200);
  const r3 = makeRes(); await handler(makeReq({ rawBody: body }), r3); assert.equal(r3.statusCode, 429);
  assert.equal(r3.getHeader('retry-after'), '60');
});

test('api/lead.js: blocca URL Holding non sicuri e sottodomini n8n non in allowlist (SSRF)', async () => {
  const handlerHolding = createLeadHandler({
    env: {
      INTERPROJECT_SYNC_SECRET: 'secret_test_123456',
      HOLDING_LEAD_INTAKE_URL: 'https://evil.example.com/api/shared/v1/lead-intake'
    },
    rateLimiter: createMemoryRateLimiter(),
    fetchImpl: async () => { throw new Error('Non dovrebbe chiamare host non in allowlist'); }
  });
  const res = makeRes();
  await handlerHolding(makeReq({
    rawBody: JSON.stringify({ name: 'Mario Rossi', email: 'mario@example.com' })
  }), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.json().code, 'INVALID_HOLDING_URL');

  const fetchedUrls = [];
  const handlerN8n = createLeadHandler({
    env: {
      INTERPROJECT_SYNC_SECRET: 'secret_test_123456',
      TOSCAN_N8N_WEBHOOK_URL: 'https://attacker.n8n.cloud/webhook/steal'
    },
    rateLimiter: createMemoryRateLimiter(),
    fetchImpl: async (url) => {
      fetchedUrls.push(url);
      return { ok: true, status: 200, json: async () => ({ ok: true, leadId: 'LEAD-SSRF-SAFE' }) };
    }
  });
  const res2 = makeRes();
  await handlerN8n(makeReq({
    rawBody: JSON.stringify({ name: 'Mario Rossi', phone: '+393331234567' })
  }), res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(fetchedUrls.length, 1);
  assert.equal(fetchedUrls[0], DEFAULT_HOLDING_LEAD_INTAKE_URL);
});

test('api/lead.js: pre-parsed req.body rispetta limite 32KiB, rifiuta array e protegge metadata/pageUrl', async () => {
  const calls = [];
  const handler = createLeadHandler({
    env: { INTERPROJECT_SYNC_SECRET: 'secret_test_123456' },
    rateLimiter: createMemoryRateLimiter(),
    fetchImpl: async (_url, opts) => {
      calls.push(JSON.parse(opts.body));
      return { ok: true, status: 207, json: async () => ({ ok: true, partial: true, leadId: 'LEAD-207' }) };
    }
  });

  const resBig = makeRes();
  await handler(makeReq({
    body: { name: 'Mario Rossi', phone: '+393331234567', note: 'a'.repeat(35000) }
  }), resBig);
  assert.equal(resBig.statusCode, 413);

  const resArr = makeRes();
  await handler(makeReq({ body: ['bad'] }), resArr);
  assert.equal(resArr.statusCode, 400);

  const dummyMeta = {};
  for (let i = 0; i < 25; i++) dummyMeta['k' + i] = 'v' + i;
  const resMeta = makeRes();
  await handler(makeReq({
    body: {
      name: 'Mario Rossi',
      phone: '+393331234567',
      city: 'Siena',
      source: 'home-form',
      pageUrl: 'https://phishing.example.com/steal',
      metadata: dummyMeta
    }
  }), resMeta);
  assert.equal(resMeta.statusCode, 200);
  assert.equal(resMeta.json().partial, true);
  assert.equal(calls[0].pageUrl, 'https://toscancostruzioni.it/');
  assert.equal(calls[0].metadata.canale, 'FORM_TOSCAN');
  assert.equal(calls[0].metadata.city, 'Siena');
  assert.equal(calls[0].metadata.source, 'home-form');
});

test('api/lead.js: invia POST S2S verso Holding con site=toscan, canale=FORM_TOSCAN e sanitizzazione', async () => {
  const calls = [];
  const handler = createLeadHandler({
    env: { INTERPROJECT_SYNC_SECRET: 'secret_holding_sync_ok' },
    rateLimiter: createMemoryRateLimiter(),
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts, parsedBody: JSON.parse(opts.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, leadId: 'LEAD-TOSCAN-99', partial: false })
      };
    }
  });

  const res = makeRes();
  await handler(makeReq({
    headers: {
      host: 'toscancostruzioni.it',
      origin: 'https://toscancostruzioni.it',
      referer: 'https://toscancostruzioni.it/#contatti'
    },
    rawBody: JSON.stringify({
      source: 'home-form',
      lang: 'it',
      nome: 'Mario <script>Rossi</script>',
      telefono: '+39 333 1234567',
      email: 'MARIO@EXAMPLE.COM',
      city: 'Firenze',
      sqm: '320',
      project: 'Villa Greve in Chianti',
      goal: 'Ristrutturare chiavi in mano',
      note: 'Richiesta sopralluogo <b>urgente</b>'
    })
  }), res);

  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.leadId, 'LEAD-TOSCAN-99');
  assert.equal(body.n8n.attempted, false);
  assert.equal(calls.length, 1);

  const call = calls[0];
  assert.equal(call.url, DEFAULT_HOLDING_LEAD_INTAKE_URL);
  assert.equal(call.opts.method, 'POST');
  assert.equal(call.opts.redirect, 'manual');
  assert.equal(call.opts.headers['x-interproject-secret'], 'secret_holding_sync_ok');
  assert.equal(call.parsedBody.site, 'toscan');
  assert.equal(call.parsedBody.metadata.canale, 'FORM_TOSCAN');
  assert.equal(call.parsedBody.email, 'mario@example.com');
  assert.ok(!call.parsedBody.name.includes('<script>'));
  assert.ok(!call.parsedBody.message.includes('<b>'));
});

test('api/lead.js: n8n opzionale in fail-soft non blocca successo Holding', async () => {
  const calls = [];
  const handler = createLeadHandler({
    env: {
      INTERPROJECT_SYNC_SECRET: 'secret_holding_sync_ok',
      TOSCAN_N8N_WEBHOOK_URL: 'https://aherreras.app.n8n.cloud/webhook/leads/toscan-costruzioni'
    },
    rateLimiter: createMemoryRateLimiter(),
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.includes('n8n.cloud')) {
        throw new Error('n8n timeout');
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, leadId: 'LEAD-TOSCAN-100' })
      };
    }
  });

  const res = makeRes();
  await handler(makeReq({
    rawBody: JSON.stringify({ name: 'Elena Bianchi', phone: '+39 340 9988776', message: 'Casale Chianti' })
  }), res);

  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.leadId, 'LEAD-TOSCAN-100');
  assert.equal(body.n8n.attempted, true);
  assert.equal(body.n8n.ok, false);
  assert.equal(calls.length, 2);
});

test('api/lead.js: fallimento upstream Holding restituisce 502 onesto (no falso ok)', async () => {
  const handler = createLeadHandler({
    env: { INTERPROJECT_SYNC_SECRET: 'secret_holding_sync_ok' },
    rateLimiter: createMemoryRateLimiter(),
    fetchImpl: async () => ({
      ok: false,
      status: 502,
      json: async () => ({ ok: false, error: 'Upstream down' })
    })
  });

  const res = makeRes();
  await handler(makeReq({
    rawBody: JSON.stringify({ name: 'Elena Bianchi', phone: '+39 340 9988776' })
  }), res);
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().ok, false);
});

test('Tracking GA4 + Meta Pixel shared/v1, CSP vercel.json e rimozione vecchio banner/n8n client', () => {
  const vercelJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const cspHeader = vercelJson.headers
    .flatMap(h => h.headers || [])
    .find(h => h.key === 'Content-Security-Policy');
  assert.ok(cspHeader, 'CSP header mancante in vercel.json');
  const csp = cspHeader.value;
  for (const requiredOrigin of [
    'https://palazzina-holding-blue-arroyo.vercel.app',
    'https://www.googletagmanager.com',
    'https://www.google-analytics.com',
    'https://*.google-analytics.com',
    'https://*.analytics.google.com',
    'https://connect.facebook.net',
    'https://www.facebook.com'
  ]) {
    assert.ok(csp.includes(requiredOrigin), `CSP privo di ${requiredOrigin}`);
  }
  assert.ok(/frame-src[^;]*https:\/\/www\.facebook\.com/.test(csp), 'frame-src deve autorizzare facebook.com');

  const publicHtmlFiles = [
    'index.html',
    'guida.html',
    'tuscany-renovation-contractor.html',
    'tuscany-hospitality-investment-general-contractor.html',
    'blog.html',
    'preventivo-tipo.html',
    'partner-architetti-agenzie-property-manager-toscana.html',
    'affitti-brevi-toscana.html',
    'agriturismo-resort-arezzo-maremma-grosseto.html',
    'agriturismo-wine-resort-siena-val-dorcia.html',
    'arredo-contract-ffe-domotica-hotel-short-term-toscana.html',
    'bonus-ristrutturazione-2026.html',
    'cambio-destinazione-uso-hotel-short-term-toscana.html',
    'costruzione-hotel-student-housing-toscana.html',
    'general-contractor-firenze.html',
    'hotel-ville-short-term-lucca-versilia.html',
    'ristrutturazione-casale-toscano.html',
    'ristrutturazione-toscana.html',
    'student-housing-pbsa-firenze-pisa.html',
    'sviluppo-immobili-short-medium-term-firenze.html'
  ];

  const trackingTagRe = /<script\s+src="https:\/\/palazzina-holding-blue-arroyo\.vercel\.app\/shared\/v1\/ui\/tracking-consent\.js"\s+data-ga4="G-2E3RWHFRHL"\s+data-privacy-url="\/privacy\.html"\s+data-brand="Toscan Costruzioni"\s+defer><\/script>/;
  for (const file of publicHtmlFiles) {
    const raw = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.match(raw, trackingTagRe, `${file} deve includere tracking-consent.js con GA4 G-2E3RWHFRHL`);
    assert.ok(!/n8n\.cloud/i.test(raw), `${file} contiene ancora URL diretto n8n.cloud`);
    assert.ok(!/G-JXTBCDYTEK/i.test(raw), `${file} contiene ancora vecchio ID G-JXTBCDYTEK`);
    assert.ok(!/Nessun cookie di profilazione/i.test(raw), `${file} contiene ancora vecchio banner informativo cookie`);
  }

  const indexRaw = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(
    indexRaw.includes('<meta name="facebook-domain-verification" content="8w017hnxzz55vpaownnggsiyf9v9ox" />'),
    'index.html deve includere meta facebook-domain-verification'
  );
  assert.ok(
    indexRaw.includes('<meta name="ba-tracking" data-pixel="1150768991036746" />'),
    'index.html deve includere meta ba-tracking con Pixel 1150768991036746'
  );
  assert.ok(
    indexRaw.includes('<link rel="alternate" type="text/plain" title="LLMs.txt" href="/llms.txt">'),
    'index.html deve esporre link alternate a /llms.txt'
  );
  assert.ok(
    indexRaw.includes("safeTrack('generate_lead'") && indexRaw.includes('window.BlueArroyoTracking.track(name, params)'),
    'index.html deve emettere generate_lead (GA4 + Meta Pixel Lead) tramite safeTrack'
  );
  const dossierJs = fs.readFileSync(path.join(ROOT, 'dossier-form.js'), 'utf8');
  const villaRaw = fs.readFileSync(path.join(ROOT, 'villa-greve-in-chianti.html'), 'utf8');
  assert.ok(
    dossierJs.includes("track('generate_lead'") && dossierJs.includes("fetch('/api/lead'"),
    'dossier-form.js deve inviare a /api/lead ed emettere generate_lead'
  );
  assert.ok(
    villaRaw.includes('data-pixel="1150768991036746"') && villaRaw.includes('tracking-consent.js') && villaRaw.includes('/dossier-form.js'),
    '/villa-greve-in-chianti deve avere Pixel, tracking-consent e dossier-form.js'
  );
  assert.ok(
    /form-action[^;]*https:\/\/www\.facebook\.com/.test(csp),
    'form-action CSP deve autorizzare facebook.com'
  );

  // GEO / AI Bot Super-Readability & solo Villa Greve in Chianti
  const robotsRaw = fs.readFileSync(path.join(ROOT, 'robots.txt'), 'utf8');
  for (const bot of ['OAI-SearchBot', 'ChatGPT-User', 'GPTBot', 'PerplexityBot', 'ClaudeBot', 'Claude-SearchBot', 'Google-Extended', 'Applebot-Extended', 'Googlebot']) {
    assert.ok(robotsRaw.includes(`User-agent: ${bot}`), `robots.txt deve autorizzare esplicitamente ${bot}`);
  }
  assert.ok(robotsRaw.includes('Sitemap: https://toscancostruzioni.it/sitemap.xml'), 'robots.txt deve includere Sitemap');

  for (const llmsFile of ['llms.txt', 'llms-full.txt']) {
    const txt = fs.readFileSync(path.join(ROOT, llmsFile), 'utf8');
    assert.ok(txt.includes('BLUEARROYO S.R.L.'), `${llmsFile} deve riportare BLUEARROYO S.R.L.`);
    assert.ok(txt.includes('07480210488'), `${llmsFile} deve riportare P.IVA 07480210488`);
    assert.ok(txt.includes('Villa Greve in Chianti'), `${llmsFile} deve riportare Villa Greve in Chianti`);
    assert.ok(txt.includes('/dossier/villa-greve-in-chianti.pdf'), `${llmsFile} deve riportare /dossier/villa-greve-in-chianti.pdf`);
    assert.ok(txt.includes('+39 351 038 0392'), `${llmsFile} deve riportare +39 351 038 0392`);
    assert.ok(!/billona|hotel\s+boutique/i.test(txt), `${llmsFile} non deve contenere Billona o Hotel Boutique`);
  }

  for (const internalFile of ['data-room.html', 'kit-commerciale.html', 'app.js']) {
    const raw = fs.readFileSync(path.join(ROOT, internalFile), 'utf8');
    assert.ok(!/n8n\.cloud/i.test(raw), `${internalFile} contiene ancora URL diretto n8n.cloud`);
    assert.ok(raw.includes('/api/lead'), `${internalFile} deve inviare tramite /api/lead`);
  }
});
