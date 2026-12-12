import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ledgerLib = require('../lib/pri-stripe-ledger.js');
const authLib = require('../lib/pri-auth.js');
const { createAuthHandler } = require('../api/pri-auth.js');
const { createLedgerHandler } = require('../api/pri-ledger.js');

const TOKEN_SECRET = 'pri_client_hmac_secret_auth_test_2026';

function makeReq({ method = 'POST', url = '/api/pri-auth', headers = {}, rawBody = '', remoteAddress = '198.51.100.10' }) {
  const stream = Readable.from(rawBody ? [Buffer.from(rawBody, 'utf8')] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  stream.socket = { remoteAddress };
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

function extractCookiePair(setCookieHeader) {
  assert.ok(setCookieHeader, 'Header Set-Cookie mancante');
  const firstPart = String(setCookieHeader).split(';')[0];
  assert.ok(firstPart.startsWith('tc_pri_token='), `Cookie atteso tc_pri_token=..., ricevuto: ${firstPart}`);
  return firstPart;
}

test('PRI Auth: fail-closed 503 senza PRI_CLIENT_TOKEN_SECRET e header sicurezza no-store/noindex', async () => {
  const handler = createAuthHandler({
    env: {},
    rateLimiter: authLib.createMemoryRateLimiter()
  });

  const resGet = makeRes();
  await handler(makeReq({ method: 'GET', url: '/api/pri-auth?status=1' }), resGet);
  assert.equal(resGet.statusCode, 503);
  assert.equal(resGet.getHeader('cache-control'), 'no-store');
  assert.equal(resGet.getHeader('x-robots-tag'), 'noindex, nofollow');
  assert.equal(resGet.json().code, 'MISSING_TOKEN_SECRET');

  const resPost = makeRes();
  await handler(makeReq({
    method: 'POST',
    rawBody: JSON.stringify({ action: 'login', email: 'aherreras.santos@gmail.com', password: 'SomePassword123!' })
  }), resPost);
  assert.equal(resPost.statusCode, 503);
  assert.equal(resPost.getHeader('cache-control'), 'no-store');
  assert.equal(resPost.getHeader('x-robots-tag'), 'noindex, nofollow');
  assert.equal(resPost.json().code, 'MISSING_TOKEN_SECRET');
});

test('PRI Auth: login Developer riuscito -> cookie HttpOnly/Secure/SameSite=Lax -> api/pri-ledger 200 -> logout Max-Age=0', async () => {
  const nowMs = 1765536000000;
  const devPassword = 'Toscan_Dev_Strong_Pass_2026!';
  const devHash = authLib.hashPassword(devPassword);

  const store = ledgerLib.createMemoryLedgerStore();
  await store.upsertClient('DEV-ADMIN', { clientName: 'Julian Herrera · Direzione', totalBudgetCents: 500000 });
  await store.applyStripeEvent({
    id: 'evt_auth_dev_1',
    type: 'payment_intent.succeeded',
    created: Math.floor(nowMs / 1000),
    data: { object: { id: 'pi_auth_dev_1', amount_received: 15000, currency: 'eur', metadata: { client_code: 'DEV-ADMIN' } } }
  });

  const env = {
    PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
    DEVELOPER_USER_EMAIL: 'aherreras.santos@gmail.com',
    PRI_DEVELOPER_PASSWORD_HASH: devHash
  };

  const authHandler = createAuthHandler({
    env,
    nowMs: () => nowMs,
    rateLimiter: authLib.createMemoryRateLimiter()
  });
  const ledgerHandler = createLedgerHandler({
    store,
    env,
    nowMs: () => nowMs
  });

  // 1. Login riuscito
  const resLogin = makeRes();
  await authHandler(makeReq({
    method: 'POST',
    headers: { host: 'toscancostruzioni.it', origin: 'https://toscancostruzioni.it' },
    rawBody: JSON.stringify({ action: 'login', email: '  AHERRERAS.SANTOS@gmail.com ', password: devPassword })
  }), resLogin);

  assert.equal(resLogin.statusCode, 200);
  assert.equal(resLogin.getHeader('cache-control'), 'no-store');
  assert.equal(resLogin.getHeader('x-robots-tag'), 'noindex, nofollow');
  const loginBody = resLogin.json();
  assert.equal(loginBody.authenticated, true);
  assert.equal(loginBody.clientCode, 'DEV-ADMIN');
  assert.equal(loginBody.role, 'developer');

  const setCookie = resLogin.getHeader('set-cookie');
  assert.match(setCookie, /\bHttpOnly\b/);
  assert.match(setCookie, /\bSecure\b/);
  assert.match(setCookie, /\bSameSite=Lax\b/);
  assert.match(setCookie, /\bPath=\//);
  const cookiePair = extractCookiePair(setCookie);

  // 2. GET ?status=1 autenticato via cookie
  const resStatus = makeRes();
  await authHandler(makeReq({
    method: 'GET',
    url: '/api/pri-auth?status=1',
    headers: { cookie: cookiePair }
  }), resStatus);
  assert.equal(resStatus.statusCode, 200);
  assert.equal(resStatus.json().authenticated, true);
  assert.equal(resStatus.json().clientCode, 'DEV-ADMIN');

  // 3. Chiamata reale a api/pri-ledger autenticata via cookie tc_pri_token
  const resLedger = makeRes();
  await ledgerHandler(makeReq({
    method: 'GET',
    url: '/api/pri-ledger',
    headers: { cookie: cookiePair }
  }), resLedger);
  assert.equal(resLedger.statusCode, 200);
  const summary = resLedger.json();
  assert.equal(summary.clientCode, 'DEV-ADMIN');
  assert.equal(summary.paidCents, 15000);
  assert.equal(summary.remainingCents, 485000);

  // 4. Logout pulito -> Max-Age=0
  const resLogout = makeRes();
  await authHandler(makeReq({
    method: 'POST',
    headers: { cookie: cookiePair },
    rawBody: JSON.stringify({ action: 'logout' })
  }), resLogout);
  assert.equal(resLogout.statusCode, 200);
  assert.equal(resLogout.json().loggedOut, true);
  const clearCookie = resLogout.getHeader('set-cookie');
  assert.match(clearCookie, /^tc_pri_token=;/);
  assert.match(clearCookie, /\bMax-Age=0\b/);
  assert.match(clearCookie, /\bHttpOnly\b/);
  assert.match(clearCookie, /\bSecure\b/);
  assert.match(clearCookie, /\bSameSite=Lax\b/);
});

test('PRI Auth: login Supabase pri_clients + token_login + protezione wildcard email', async () => {
  const nowMs = 1765536000000;
  const clientPassword = 'Cliente_VillaClaudia_2026!';
  const clientHash = authLib.hashPassword(clientPassword);

  const sbRows = [
    {
      client_code: 'CLI-CHIANTI',
      client_name: 'Villa Greve in Chianti Srl',
      email: 'cliente@grevechianti.it',
      password_hash: clientHash
    }
  ];

  const mockFetch = async (urlStr) => {
    const u = new URL(urlStr);
    assert.ok(u.pathname.endsWith('/rest/v1/pri_clients'));
    const ilike = u.searchParams.get('email') || '';
    const rawEmail = ilike.replace(/^ilike\./, '').toLowerCase();
    const matched = sbRows.filter(r => r.email.toLowerCase() === rawEmail);
    return {
      ok: true,
      status: 200,
      async json() { return matched; }
    };
  };

  const env = {
    PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_KEY: 'mock-sb-key'
  };

  const authHandler = createAuthHandler({
    env,
    nowMs: () => nowMs,
    fetchImpl: mockFetch,
    rateLimiter: authLib.createMemoryRateLimiter()
  });

  // Login cliente via Supabase REST
  const resClient = makeRes();
  await authHandler(makeReq({
    method: 'POST',
    rawBody: JSON.stringify({ action: 'login', email: 'cliente@grevechianti.it', password: clientPassword })
  }), resClient);
  assert.equal(resClient.statusCode, 200);
  assert.equal(resClient.json().clientCode, 'CLI-CHIANTI');
  assert.equal(resClient.json().role, 'client');
  assert.match(resClient.getHeader('set-cookie'), /tc_pri_token=.*HttpOnly; Secure; SameSite=Lax/);

  // Wildcard email injection rifiutato con 401
  const resWild = makeRes();
  await authHandler(makeReq({
    method: 'POST',
    rawBody: JSON.stringify({ action: 'login', email: '%@grevechianti.it', password: clientPassword })
  }), resWild);
  assert.equal(resWild.statusCode, 401);
  assert.equal(resWild.getHeader('set-cookie'), undefined);

  // Login con token firmato (Codice / Token di accesso)
  const adminIssuedToken = ledgerLib.signClientToken('CLI-CHIANTI', TOKEN_SECRET, 3600, nowMs);
  const resTokenLogin = makeRes();
  await authHandler(makeReq({
    method: 'POST',
    rawBody: JSON.stringify({ action: 'token_login', accessToken: adminIssuedToken })
  }), resTokenLogin);
  assert.equal(resTokenLogin.statusCode, 200);
  assert.equal(resTokenLogin.json().clientCode, 'CLI-CHIANTI');
  assert.match(resTokenLogin.getHeader('set-cookie'), /tc_pri_token=/);
});

test('PRI Auth: password errata 401, anti-user-enumeration identico e brute-force 429', async () => {
  const nowMs = 1765536000000;
  const devHash = authLib.hashPassword('Correct_Password_2026!');

  const env = {
    PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
    DEVELOPER_USER_EMAIL: 'aherreras.santos@gmail.com',
    PRI_DEVELOPER_PASSWORD_HASH: devHash
  };

  const authHandler = createAuthHandler({
    env,
    nowMs: () => nowMs,
    findClientByEmail: async () => null,
    rateLimiter: authLib.createMemoryRateLimiter({ maxFailures: 5, maxIpFailures: 15, windowMs: 900000 })
  });

  // 1. Password errata su account esistente -> 401
  const resWrongPw = makeRes();
  await authHandler(makeReq({
    method: 'POST',
    remoteAddress: '203.0.113.5',
    rawBody: JSON.stringify({ action: 'login', email: 'aherreras.santos@gmail.com', password: 'WrongPassword!' })
  }), resWrongPw);

  // 2. Account inesistente -> risposta identica (anti-user-enumeration)
  const resUnknownUser = makeRes();
  await authHandler(makeReq({
    method: 'POST',
    remoteAddress: '203.0.113.6',
    rawBody: JSON.stringify({ action: 'login', email: 'inesistente@example.com', password: 'WrongPassword!' })
  }), resUnknownUser);

  assert.equal(resWrongPw.statusCode, 401);
  assert.equal(resUnknownUser.statusCode, 401);
  assert.deepEqual(resWrongPw.json(), resUnknownUser.json());
  assert.equal(resWrongPw.getHeader('set-cookie'), undefined);
  assert.equal(resUnknownUser.getHeader('set-cookie'), undefined);

  // 3. Brute-force: 5 tentativi falliti su stesso IP+email -> 6° tentativo bloccato con 429
  for (let i = 0; i < 4; i++) {
    const r = makeRes();
    await authHandler(makeReq({
      method: 'POST',
      remoteAddress: '203.0.113.5',
      rawBody: JSON.stringify({ action: 'login', email: 'aherreras.santos@gmail.com', password: 'WrongPassword!' })
    }), r);
    assert.equal(r.statusCode, 401);
  }

  // Anche con password corretta, dopo 5 fallimenti deve rispondere 429
  const resBlocked = makeRes();
  await authHandler(makeReq({
    method: 'POST',
    remoteAddress: '203.0.113.5',
    rawBody: JSON.stringify({ action: 'login', email: 'aherreras.santos@gmail.com', password: 'Correct_Password_2026!' })
  }), resBlocked);
  assert.equal(resBlocked.statusCode, 429);
  assert.equal(resBlocked.json().code, 'RATE_LIMITED');
  assert.ok(Number(resBlocked.getHeader('retry-after')) > 0);
  assert.equal(resBlocked.getHeader('set-cookie'), undefined);
});

test('PRI Auth: blocco CSRF Origin esterna (403) e payload oltre 16 KiB (413)', async () => {
  const authHandler = createAuthHandler({
    env: { PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET },
    rateLimiter: authLib.createMemoryRateLimiter()
  });

  const resCsrf = makeRes();
  await authHandler(makeReq({
    method: 'POST',
    headers: { host: 'toscancostruzioni.it', origin: 'https://attacker.example' },
    rawBody: JSON.stringify({ action: 'login', email: 'a@b.it', password: 'x' })
  }), resCsrf);
  assert.equal(resCsrf.statusCode, 403);
  assert.equal(resCsrf.json().code, 'FORBIDDEN_ORIGIN');

  const resHuge = makeRes();
  await authHandler(makeReq({
    method: 'POST',
    rawBody: JSON.stringify({ action: 'login', email: 'a@b.it', password: 'x'.repeat(20000) })
  }), resHuge);
  assert.equal(resHuge.statusCode, 413);
});

test('PRI Auth CLI: scripts/hash-pri-password.mjs produce hash scrypt verificabile da verifyPasswordHash', async () => {
  const { execFileSync } = await import('node:child_process');
  const testSecret = 'Cli_Test_Password_Only_2026!';
  const out = execFileSync(process.execPath, ['scripts/hash-pri-password.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, PRI_PASSWORD: testSecret },
    encoding: 'utf8'
  }).trim();

  assert.match(out, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal(out.includes(testSecret), false);
  assert.equal(authLib.verifyPasswordHash(testSecret, out), true);
  assert.equal(authLib.verifyPasswordHash('Wrong_Password_2026!', out), false);

  // Deve fallire con exit code !== 0 se PRI_PASSWORD="" o se passati argomenti CLI
  assert.throws(() => {
    execFileSync(process.execPath, ['scripts/hash-pri-password.mjs', 'extra-arg'], {
      cwd: process.cwd(),
      env: { ...process.env, PRI_PASSWORD: testSecret },
      stdio: 'pipe'
    });
  });
  assert.throws(() => {
    execFileSync(process.execPath, ['scripts/hash-pri-password.mjs'], {
      cwd: process.cwd(),
      env: { ...process.env, PRI_PASSWORD: '' },
      stdio: 'pipe'
    });
  });
});

test('PRI Auth Red Team Edge Cases: 503 senza store, devEmail senza fallback Supabase, Origin HTTP non locale, req.body, scrypt bounds, token TTL', async () => {
  const nowMs = 1765536000000;
  const devHash = authLib.hashPassword('Dev_Strong_2026!');

  // 1. Nessun auth store configurato (né devHash né Supabase) -> fail-closed 503
  const noStoreHandler = createAuthHandler({
    env: { PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET },
    rateLimiter: authLib.createMemoryRateLimiter()
  });
  const resNoStore = makeRes();
  await noStoreHandler(makeReq({
    method: 'POST',
    rawBody: JSON.stringify({ action: 'login', email: 'test@example.com', password: 'Password123!' })
  }), resNoStore);
  assert.equal(resNoStore.statusCode, 503);
  assert.equal(resNoStore.json().code, 'AUTH_STORE_UNAVAILABLE');

  // 2. Developer email con password errata non cade su Supabase (niente 503 né doppio scrypt)
  let supabaseCalled = false;
  const devNoFallbackHandler = createAuthHandler({
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      DEVELOPER_USER_EMAIL: 'aherreras.santos@gmail.com',
      PRI_DEVELOPER_PASSWORD_HASH: devHash
    },
    nowMs: () => nowMs,
    findClientByEmail: async () => {
      supabaseCalled = true;
      throw new Error('Should not be called');
    },
    rateLimiter: authLib.createMemoryRateLimiter()
  });
  const resDevWrong = makeRes();
  await devNoFallbackHandler(makeReq({
    method: 'POST',
    rawBody: JSON.stringify({ action: 'login', email: 'aherreras.santos@gmail.com', password: 'WrongPassword!' })
  }), resDevWrong);
  assert.equal(resDevWrong.statusCode, 401);
  assert.equal(supabaseCalled, false);

  // 3. Origin HTTP su dominio pubblico non locale rifiutato con 403
  const resHttpOrigin = makeRes();
  await devNoFallbackHandler(makeReq({
    method: 'POST',
    headers: { host: 'toscancostruzioni.it', origin: 'http://toscancostruzioni.it' },
    rawBody: JSON.stringify({ action: 'login', email: 'aherreras.santos@gmail.com', password: 'Dev_Strong_2026!' })
  }), resHttpOrigin);
  assert.equal(resHttpOrigin.statusCode, 403);

  // 4. req.body pre-parsato: array -> 400, >16KiB -> 413, body vuoto -> 400
  const reqArr = makeReq({ method: 'POST' });
  reqArr.body = [];
  const resArr = makeRes();
  await devNoFallbackHandler(reqArr, resArr);
  assert.equal(resArr.statusCode, 400);

  const reqBig = makeReq({ method: 'POST' });
  reqBig.body = { action: 'login', email: 'a@b.it', password: 'x'.repeat(20000) };
  const resBig = makeRes();
  await devNoFallbackHandler(reqBig, resBig);
  assert.equal(resBig.statusCode, 413);

  const resEmpty = makeRes();
  await devNoFallbackHandler(makeReq({ method: 'POST', rawBody: '' }), resEmpty);
  assert.equal(resEmpty.statusCode, 400);

  // 5. parseScryptHash rifiuta parametri oltre 64 MiB e caratteri non-base64url
  assert.equal(authLib.parseScryptHash('scrypt$65536$8$1$abcdefgh$abcdefghijklmnop'), null);
  assert.equal(authLib.parseScryptHash('scrypt$16384$8$1$abc+def$abcdefghijklmnop'), null);

  // 6. token_login allinea Max-Age alla scadenza residua del token
  const shortToken = ledgerLib.signClientToken('CLI-TTL', TOKEN_SECRET, 300, nowMs);
  const resShort = makeRes();
  await devNoFallbackHandler(makeReq({
    method: 'POST',
    rawBody: JSON.stringify({ action: 'token_login', accessToken: shortToken })
  }), resShort);
  assert.equal(resShort.statusCode, 200);
  assert.match(resShort.getHeader('set-cookie'), /\bMax-Age=300\b/);

  // 7. Un altro IP non resta bloccato dai tentativi falliti su un IP diverso (anti global account lockout DoS)
  const rl = authLib.createMemoryRateLimiter({ maxFailures: 2, maxIpFailures: 10 });
  const antiDosHandler = createAuthHandler({
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      DEVELOPER_USER_EMAIL: 'aherreras.santos@gmail.com',
      PRI_DEVELOPER_PASSWORD_HASH: devHash
    },
    nowMs: () => nowMs,
    rateLimiter: rl
  });
  for (let i = 0; i < 3; i++) {
    const r = makeRes();
    await antiDosHandler(makeReq({
      method: 'POST',
      headers: { 'x-vercel-forwarded-for': '198.51.100.77' },
      rawBody: JSON.stringify({ action: 'login', email: 'aherreras.santos@gmail.com', password: 'bad' })
    }), r);
  }
  const resLegitOtherIp = makeRes();
  await antiDosHandler(makeReq({
    method: 'POST',
    headers: { 'x-vercel-forwarded-for': '203.0.113.99' },
    rawBody: JSON.stringify({ action: 'login', email: 'aherreras.santos@gmail.com', password: 'Dev_Strong_2026!' })
  }), resLegitOtherIp);
  assert.equal(resLegitOtherIp.statusCode, 200);
});
