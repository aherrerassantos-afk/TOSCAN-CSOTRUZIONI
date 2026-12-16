import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { signClientToken } = require('../lib/pri-stripe-ledger.js');
const { createCantiereMediaHandler, parseSafeUpstreamBase } = require('../api/cantiere-media.js');

const TOKEN_SECRET = 'pri_client_hmac_secret_media_test_2026';
const SYNC_SECRET = 'interproject_sync_secret_test_2026';
const VALID_BASE = 'https://smartsbookings.com';
const NOW_MS = 1765536000000;

function makeReq({ method = 'GET', url = '/api/cantiere-media', headers = {} } = {}) {
  const stream = Readable.from([]);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  return stream;
}

function makeRes({ withWrite = false } = {}) {
  const headers = new Map();
  const chunks = [];
  const res = {
    statusCode: 200,
    writableEnded: false,
    headersSent: false,
    setHeader(k, v) {
      headers.set(String(k).toLowerCase(), v);
    },
    getHeader(k) {
      return headers.get(String(k).toLowerCase());
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      res.headersSent = true;
      res.writableEnded = true;
    },
    json() {
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    },
    buffer() {
      return Buffer.concat(chunks);
    }
  };
  if (withWrite) {
    res.write = function (chunk) {
      res.headersSent = true;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
  }
  return res;
}

function makeValidToken(clientCode = 'CLI-MEDIA-1', ttlSec = 3600) {
  return signClientToken(clientCode, TOKEN_SECRET, ttlSec, NOW_MS);
}

test('cantiere-media: 405 su metodo non GET e 401 senza token o con token invalido/scaduto', async () => {
  const handler = createCantiereMediaHandler({
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      SMARTSBOOKINGS_API_URL: VALID_BASE,
      INTERPROJECT_SYNC_SECRET: SYNC_SECRET
    },
    nowMs: () => NOW_MS
  });

  const res405 = makeRes();
  await handler(makeReq({ method: 'POST' }), res405);
  assert.equal(res405.statusCode, 405);
  assert.equal(res405.getHeader('allow'), 'GET');

  const resNoTok = makeRes();
  await handler(makeReq(), resNoTok);
  assert.equal(resNoTok.statusCode, 401);
  assert.equal(resNoTok.json().authenticated, false);
  assert.equal(resNoTok.json().code, 'MISSING_TOKEN');

  const resBadTok = makeRes();
  await handler(makeReq({ headers: { authorization: 'Bearer forged.token' } }), resBadTok);
  assert.equal(resBadTok.statusCode, 401);
  assert.equal(resBadTok.json().code, 'INVALID_TOKEN');

  const expiredToken = signClientToken('CLI-MEDIA-1', TOKEN_SECRET, 60, NOW_MS - 120_000);
  const resExpired = makeRes();
  await handler(makeReq({ headers: { cookie: `tc_pri_token=${expiredToken}` } }), resExpired);
  assert.equal(resExpired.statusCode, 401);
  assert.equal(resExpired.json().code, 'EXPIRED_TOKEN');
});

test('cantiere-media: 503 fail-closed se mancano PRI_CLIENT_TOKEN_SECRET, SMARTSBOOKINGS_API_URL o INTERPROJECT_SYNC_SECRET', async () => {
  const token = makeValidToken('CLI-503');

  const noTokenSecret = createCantiereMediaHandler({
    env: { SMARTSBOOKINGS_API_URL: VALID_BASE, INTERPROJECT_SYNC_SECRET: SYNC_SECRET },
    nowMs: () => NOW_MS
  });
  const r1 = makeRes();
  await noTokenSecret(makeReq({ headers: { authorization: `Bearer ${token}` } }), r1);
  assert.equal(r1.statusCode, 503);
  assert.equal(r1.json().code, 'MISSING_TOKEN_SECRET');

  const noBaseUrl = createCantiereMediaHandler({
    env: { PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET, INTERPROJECT_SYNC_SECRET: SYNC_SECRET },
    nowMs: () => NOW_MS
  });
  const r2 = makeRes();
  await noBaseUrl(makeReq({ headers: { authorization: `Bearer ${token}` } }), r2);
  assert.equal(r2.statusCode, 503);
  assert.equal(r2.json().code, 'MISSING_SYNC_URL');

  const noSyncSecret = createCantiereMediaHandler({
    env: { PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET, SMARTSBOOKINGS_API_URL: VALID_BASE },
    nowMs: () => NOW_MS
  });
  const r3 = makeRes();
  await noSyncSecret(makeReq({ headers: { authorization: `Bearer ${token}` } }), r3);
  assert.equal(r3.statusCode, 503);
  assert.equal(r3.json().code, 'MISSING_SYNC_SECRET');
});

test('cantiere-media: allowlist rigorosa anti-SSRF su SMARTSBOOKINGS_API_URL', async () => {
  assert.equal(parseSafeUpstreamBase('https://smartsbookings.com').ok, true);
  assert.equal(parseSafeUpstreamBase('https://www.smartsbookings.com/').origin, 'https://www.smartsbookings.com');

  const disallowedUrls = [
    'http://smartsbookings.com',
    'https://evil.example.com',
    'https://sub.smartsbookings.com',
    'http://127.0.0.1:3000',
    'http://169.254.169.254/latest/meta-data',
    'https://smartsbookings.com:8443',
    'https://smartsbookings.com:443',
    'https://user:pass@smartsbookings.com',
    'https://smartsbookings.com/api/evil',
    'https://smartsbookings.com?foo=bar',
    'https://smartsbookings.com#frag'
  ];

  const token = makeValidToken('CLI-SSRF');
  for (const badUrl of disallowedUrls) {
    let fetchCalled = false;
    const handler = createCantiereMediaHandler({
      env: {
        PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
        SMARTSBOOKINGS_API_URL: badUrl,
        INTERPROJECT_SYNC_SECRET: SYNC_SECRET
      },
      nowMs: () => NOW_MS,
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      }
    });
    const res = makeRes();
    await handler(makeReq({ headers: { authorization: `Bearer ${token}` } }), res);
    assert.equal(res.statusCode, 503, `URL non sicura ${badUrl} deve restituire 503`);
    assert.equal(fetchCalled, false, `Fetch non deve essere chiamato per ${badUrl}`);
  }
});

test('cantiere-media: anti-IDOR ignora clientCode in query string e mappa URL al proxy same-origin senza URL Blob esterni', async () => {
  const token = makeValidToken('CLI-REAL-42');
  const seenCalls = [];

  const handler = createCantiereMediaHandler({
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      SMARTSBOOKINGS_API_URL: 'https://www.smartsbookings.com',
      INTERPROJECT_SYNC_SECRET: SYNC_SECRET
    },
    nowMs: () => NOW_MS,
    fetchImpl: async (url, opts) => {
      seenCalls.push({ url, opts });
      return new Response(
        JSON.stringify({
          projects: [
            {
              id: 'tp_1',
              projectCode: 'PRJ-CHIANTI',
              title: 'Villa Greve in Chianti',
              location: 'Greve in Chianti (Chianti)',
              salPhase: 'SAL1_MURARIE_25',
              coverUrl: 'https://abc123.public.blob.vercel-storage.com/secret-cover.jpg',
              coverPhotoId: 'photo_cover_001',
              photos: [
                {
                  id: 'photo_sal1_001',
                  url: 'https://abc123.public.blob.vercel-storage.com/sal1-1.jpg',
                  salPhase: 'SAL1_MURARIE_25',
                  caption: 'Tramezzature completate',
                  takenAt: '2026-12-05T10:30:00Z'
                },
                {
                  id: 'bad',
                  url: 'https://abc123.public.blob.vercel-storage.com/ignored.jpg',
                  salPhase: 'SAL1_MURARIE_25',
                  caption: 'ID non valido deve essere scartato'
                }
              ]
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
  });

  const res = makeRes();
  await handler(
    makeReq({
      url: '/api/cantiere-media?clientCode=ATTACKER_999&client=HACK',
      headers: { cookie: `tc_pri_token=${encodeURIComponent(token)}` }
    }),
    res
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.getHeader('cache-control'), 'private, no-store');
  assert.equal(res.getHeader('x-content-type-options'), 'nosniff');

  assert.equal(seenCalls.length, 1);
  assert.equal(
    seenCalls[0].url,
    'https://www.smartsbookings.com/api/sync/toscan-projects?clientCode=CLI-REAL-42'
  );
  assert.equal(seenCalls[0].opts.headers['x-interproject-secret'], SYNC_SECRET);
  assert.equal(seenCalls[0].opts.redirect, 'error');
  assert.ok(seenCalls[0].opts.signal, 'Deve impostare AbortSignal timeout');

  const body = res.json();
  assert.equal(body.authenticated, true);
  assert.equal(body.clientCode, 'CLI-REAL-42');
  assert.equal(body.projects.length, 1);
  assert.equal(body.projects[0].projectCode, 'PRJ-CHIANTI');
  assert.equal(body.projects[0].coverUrl, '/api/cantiere-media?photoId=photo_cover_001');
  assert.equal(body.projects[0].photos.length, 1);
  assert.equal(body.projects[0].photos[0].url, '/api/cantiere-media?photoId=photo_sal1_001');
  assert.equal(JSON.stringify(body).includes('blob.vercel-storage.com'), false);
});

test('cantiere-media: 400 su photoId non valido', async () => {
  const token = makeValidToken('CLI-PHOTO');
  let fetchCalled = false;
  const handler = createCantiereMediaHandler({
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      SMARTSBOOKINGS_API_URL: VALID_BASE,
      INTERPROJECT_SYNC_SECRET: SYNC_SECRET
    },
    nowMs: () => NOW_MS,
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response('', { status: 200 });
    }
  });

  const invalidIds = ['', 'short', '../etc/passwd', 'photo$invalid', 'a'.repeat(65)];
  for (const pid of invalidIds) {
    const res = makeRes();
    await handler(
      makeReq({
        url: `/api/cantiere-media?photoId=${encodeURIComponent(pid)}`,
        headers: { authorization: `Bearer ${token}` }
      }),
      res
    );
    assert.equal(res.statusCode, 400, `photoId "${pid}" deve restituire 400`);
    assert.equal(res.json().code, 'INVALID_PHOTO_ID');
  }
  assert.equal(fetchCalled, false);
});

test('cantiere-media: proxy binario rifiuta image/svg+xml e text/html e streamma immagini whitelistate', async () => {
  const token = makeValidToken('CLI-BIN-7');

  for (const badMime of ['image/svg+xml', 'text/html', 'text/html; charset=utf-8', 'application/octet-stream', '']) {
    const handlerBad = createCantiereMediaHandler({
      env: {
        PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
        SMARTSBOOKINGS_API_URL: VALID_BASE,
        INTERPROJECT_SYNC_SECRET: SYNC_SECRET
      },
      nowMs: () => NOW_MS,
      fetchImpl: async () =>
        new Response('<svg onload="alert(1)"></svg>', {
          status: 200,
          headers: badMime ? { 'content-type': badMime } : {}
        })
    });
    const resBad = makeRes({ withWrite: true });
    await handlerBad(
      makeReq({
        url: '/api/cantiere-media?photoId=photo_valid_1234',
        headers: { authorization: `Bearer ${token}` }
      }),
      resBad
    );
    assert.equal(resBad.statusCode, 502, `MIME pericoloso "${badMime}" deve essere bloccato`);
    assert.equal(resBad.json().code, 'DISALLOWED_MEDIA_TYPE');
  }

  const fakePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const upstreamCalls = [];
  const handlerGood = createCantiereMediaHandler({
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      SMARTSBOOKINGS_API_URL: VALID_BASE,
      INTERPROJECT_SYNC_SECRET: SYNC_SECRET
    },
    nowMs: () => NOW_MS,
    fetchImpl: async (url, opts) => {
      upstreamCalls.push({ url, opts });
      return new Response(fakePngBytes, {
        status: 200,
        headers: { 'content-type': 'image/png; charset=binary' }
      });
    }
  });

  const resGood = makeRes({ withWrite: true });
  await handlerGood(
    makeReq({
      url: '/api/cantiere-media?photoId=photo_valid_1234&clientCode=SPOOFED',
      headers: { authorization: `Bearer ${token}` }
    }),
    resGood
  );

  assert.equal(resGood.statusCode, 200);
  assert.equal(resGood.getHeader('content-type'), 'image/png');
  assert.equal(resGood.getHeader('x-content-type-options'), 'nosniff');
  assert.equal(resGood.getHeader('cache-control'), 'private, no-store');
  assert.equal(resGood.getHeader('x-robots-tag'), 'noindex, nofollow');
  assert.equal(resGood.getHeader('content-security-policy'), "default-src 'none'");
  assert.deepEqual(resGood.buffer(), fakePngBytes);
  assert.equal(
    upstreamCalls[0].url,
    'https://smartsbookings.com/api/sync/toscan-media/photo_valid_1234?clientCode=CLI-BIN-7'
  );
  assert.equal(upstreamCalls[0].opts.headers['x-interproject-secret'], SYNC_SECRET);
  assert.equal(upstreamCalls[0].opts.redirect, 'error');
});

test('cantiere-media: gestisce timeout upstream con 504 fail-closed senza dati finti', async () => {
  const token = makeValidToken('CLI-TIMEOUT');
  const handlerTimeout = createCantiereMediaHandler({
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      SMARTSBOOKINGS_API_URL: VALID_BASE,
      INTERPROJECT_SYNC_SECRET: SYNC_SECRET
    },
    nowMs: () => NOW_MS,
    fetchImpl: async () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }
  });

  const resJson = makeRes();
  await handlerTimeout(makeReq({ headers: { authorization: `Bearer ${token}` } }), resJson);
  assert.equal(resJson.statusCode, 504);
  assert.equal(resJson.json().available, false);
  assert.equal(resJson.json().code, 'UPSTREAM_TIMEOUT');

  const resBin = makeRes();
  await handlerTimeout(
    makeReq({
      url: '/api/cantiere-media?photoId=photo_valid_1234',
      headers: { authorization: `Bearer ${token}` }
    }),
    resBin
  );
  assert.equal(resBin.statusCode, 504);
  assert.equal(resBin.json().code, 'UPSTREAM_TIMEOUT');
});

test('cantiere-media: gestione passthrough 404/403, JSON malformato, Content-Length > 15MiB e crash mid-stream', async () => {
  const token = makeValidToken('CLI-EDGE-9');

  // 1. 404 e 403 upstream su media + JSON malformato
  const handler404 = createCantiereMediaHandler({
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      SMARTSBOOKINGS_API_URL: VALID_BASE,
      INTERPROJECT_SYNC_SECRET: SYNC_SECRET
    },
    nowMs: () => NOW_MS,
    fetchImpl: async (url) => {
      if (url.includes('toscan-projects')) {
        return new Response('not-valid-json{', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('photo_missing_1')) {
        return new Response('missing', { status: 404 });
      }
      return new Response('forbidden', { status: 403 });
    }
  });

  const rJsonErr = makeRes();
  await handler404(makeReq({ headers: { authorization: `Bearer ${token}` } }), rJsonErr);
  assert.equal(rJsonErr.statusCode, 502);
  assert.equal(rJsonErr.json().code, 'INVALID_UPSTREAM_JSON');

  const r404 = makeRes();
  await handler404(makeReq({ url: '/api/cantiere-media?photoId=photo_missing_1', headers: { authorization: `Bearer ${token}` } }), r404);
  assert.equal(r404.statusCode, 404);
  assert.equal(r404.json().code, 'MEDIA_NOT_FOUND');

  const r403 = makeRes();
  await handler404(makeReq({ url: '/api/cantiere-media?photoId=photo_forbid_01', headers: { authorization: `Bearer ${token}` } }), r403);
  assert.equal(r403.statusCode, 403);

  // 2. Content-Length oltre 15 MiB e chunk > 15 MiB prima dell'invio header
  const handlerTooBig = createCantiereMediaHandler({
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      SMARTSBOOKINGS_API_URL: VALID_BASE,
      INTERPROJECT_SYNC_SECRET: SYNC_SECRET
    },
    nowMs: () => NOW_MS,
    fetchImpl: async (url) => {
      if (url.includes('photo_header_big')) {
        return new Response('', {
          status: 200,
          headers: { 'content-type': 'image/jpeg', 'content-length': String(16 * 1024 * 1024) }
        });
      }
      const hugeChunk = new Uint8Array(16 * 1024 * 1024);
      return new Response(hugeChunk, {
        status: 200,
        headers: { 'content-type': 'image/jpeg' }
      });
    }
  });

  const rBigHdr = makeRes({ withWrite: true });
  await handlerTooBig(makeReq({ url: '/api/cantiere-media?photoId=photo_header_big', headers: { authorization: `Bearer ${token}` } }), rBigHdr);
  assert.equal(rBigHdr.statusCode, 502);
  assert.equal(rBigHdr.json().code, 'MEDIA_TOO_LARGE');

  const rBigStream = makeRes({ withWrite: true });
  await handlerTooBig(makeReq({ url: '/api/cantiere-media?photoId=photo_stream_big', headers: { authorization: `Bearer ${token}` } }), rBigStream);
  assert.equal(rBigStream.statusCode, 502);
  assert.equal(rBigStream.json().code, 'MEDIA_TOO_LARGE');
  assert.notEqual(rBigStream.getHeader('content-security-policy'), "default-src 'none'");

  // 3. Errore mid-stream dopo invio del primo chunk -> chiude/distrugge la response senza lasciarla appesa
  const failingStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));
    },
    pull() {
      const err = new Error('Connection reset mid-stream');
      err.name = 'TimeoutError';
      return Promise.reject(err);
    }
  });
  const handlerMidCrash = createCantiereMediaHandler({
    env: {
      PRI_CLIENT_TOKEN_SECRET: TOKEN_SECRET,
      SMARTSBOOKINGS_API_URL: VALID_BASE,
      INTERPROJECT_SYNC_SECRET: SYNC_SECRET
    },
    nowMs: () => NOW_MS,
    fetchImpl: async () => new Response(failingStream, {
      status: 200,
      headers: { 'content-type': 'image/jpeg' }
    })
  });
  const rMid = makeRes({ withWrite: true });
  let destroyed = false;
  rMid.destroy = () => {
    destroyed = true;
    rMid.writableEnded = true;
  };
  await handlerMidCrash(makeReq({ url: '/api/cantiere-media?photoId=photo_mid_crash1', headers: { authorization: `Bearer ${token}` } }), rMid);
  assert.equal(rMid.statusCode, 200);
  assert.equal(destroyed, true);
  assert.equal(rMid.writableEnded, true);
});
