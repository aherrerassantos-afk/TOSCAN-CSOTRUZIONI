'use strict';

const {
  cleanId,
  signClientToken,
  verifyClientToken
} = require('../lib/pri-stripe-ledger');
const {
  DEFAULT_DEVELOPER_EMAIL,
  DEFAULT_DEVELOPER_CLIENT_CODE,
  MAX_PASSWORD_LEN,
  normalizeEmail,
  parseScryptHash,
  verifyPasswordHash,
  runDummyScryptCheck,
  hasSupabaseConfig,
  findSupabaseClientByEmail,
  createMemoryRateLimiter,
  formatSessionCookie,
  formatClearSessionCookie
} = require('../lib/pri-auth');

const MAX_BODY_BYTES = 16384; // 16 KiB
const DEFAULT_SESSION_TTL_SECONDS = 86400; // 24 ore

const defaultRateLimiter = createMemoryRateLimiter();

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
    if (map.has(k)) continue;
    const rawVal = seg.slice(idx + 1).trim();
    try {
      map.set(k, decodeURIComponent(rawVal));
    } catch (_) {
      // Preserva il valore grezzo cosi' verifyClientToken restituisce INVALID_TOKEN invece di MISSING_TOKEN
      map.set(k, rawVal);
    }
  }
  return map;
}

function extractClientToken(req) {
  const auth = getHeaderCaseInsensitive(req.headers, 'authorization').trim();
  if (/^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  const cookies = parseCookies(getHeaderCaseInsensitive(req.headers, 'cookie'));
  return (cookies.get('tc_pri_token') || '').trim();
}

function extractClientIp(req) {
  // Preferisce header valorizzati direttamente dal proxy Vercel / reverse proxy prima di X-Forwarded-For
  const vercelXff = getHeaderCaseInsensitive(req.headers, 'x-vercel-forwarded-for');
  if (vercelXff) {
    const first = vercelXff.split(',')[0].trim();
    if (first) return first;
  }
  const realIp = getHeaderCaseInsensitive(req.headers, 'x-real-ip').trim();
  if (realIp) return realIp;
  if (req.socket && req.socket.remoteAddress) return String(req.socket.remoteAddress);
  const xff = getHeaderCaseInsensitive(req.headers, 'x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0].trim();
    if (first) return first;
  }
  return 'unknown';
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
      if (buf.length > MAX_BODY_BYTES) {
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
      if (Buffer.byteLength(JSON.stringify(req.body), 'utf8') > MAX_BODY_BYTES) {
        const err = new Error('Payload troppo grande');
        err.statusCode = 413;
        throw err;
      }
      return req.body;
    }
  }

  let rawBuf;
  if (Buffer.isBuffer(req.rawBody)) {
    if (req.rawBody.length > MAX_BODY_BYTES) {
      const err = new Error('Payload troppo grande');
      err.statusCode = 413;
      throw err;
    }
    rawBuf = req.rawBody;
  } else if (typeof req.rawBody === 'string') {
    const buf = Buffer.from(req.rawBody, 'utf8');
    if (buf.length > MAX_BODY_BYTES) {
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
      if (total > MAX_BODY_BYTES) {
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
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new Error('Corpo JSON non valido');
      err.statusCode = 400;
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err && err.statusCode) throw err;
    const parseErr = new Error('JSON richiesta non valido');
    parseErr.statusCode = 400;
    throw parseErr;
  }
}

function createAuthHandler(deps = {}) {
  const rateLimiter = deps.rateLimiter || defaultRateLimiter;

  return async function priAuthHandler(req, res) {
    const method = String(req.method || '').toUpperCase();
    const env = deps.env || process.env;
    const nowMs = typeof deps.nowMs === 'function' ? deps.nowMs() : Date.now();
    const tokenSecret = (env.PRI_CLIENT_TOKEN_SECRET || '').trim();

    if (method === 'GET') {
      if (!tokenSecret) {
        return sendJson(res, 503, {
          authenticated: false,
          error: 'PRI_CLIENT_TOKEN_SECRET non configurato',
          code: 'MISSING_TOKEN_SECRET'
        });
      }
      const token = extractClientToken(req);
      const check = verifyClientToken(token, tokenSecret, nowMs);
      if (!check.ok) {
        return sendJson(res, check.status || 401, {
          authenticated: false,
          error: check.error,
          code: check.code
        });
      }
      const devClientCode = cleanId(env.PRI_DEVELOPER_CLIENT_CODE || DEFAULT_DEVELOPER_CLIENT_CODE) || DEFAULT_DEVELOPER_CLIENT_CODE;
      return sendJson(res, 200, {
        authenticated: true,
        clientCode: check.clientCode,
        role: check.clientCode === devClientCode ? 'developer' : 'client',
        iat: check.iat,
        exp: check.exp
      });
    }

    if (method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return sendJson(res, 405, { authenticated: false, error: 'Metodo non consentito' });
    }

    if (!isSameOriginPost(req)) {
      return sendJson(res, 403, {
        authenticated: false,
        error: 'Origine richiesta non consentita',
        code: 'FORBIDDEN_ORIGIN'
      });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, (err && err.statusCode) || 400, {
        authenticated: false,
        error: (err && err.message) || 'Richiesta non valida'
      });
    }

    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'login';

    if (action === 'logout') {
      res.setHeader('Set-Cookie', formatClearSessionCookie());
      return sendJson(res, 200, {
        authenticated: false,
        loggedOut: true
      });
    }

    if (!tokenSecret) {
      return sendJson(res, 503, {
        authenticated: false,
        error: 'PRI_CLIENT_TOKEN_SECRET non configurato',
        code: 'MISSING_TOKEN_SECRET'
      });
    }

    if (action !== 'login' && action !== 'token' && action !== 'token_login') {
      return sendJson(res, 400, {
        authenticated: false,
        error: 'Azione non supportata',
        code: 'UNSUPPORTED_ACTION'
      });
    }

    const clientIp = extractClientIp(req);
    const accessToken = typeof (body.accessToken || body.token) === 'string'
      ? (body.accessToken || body.token).trim()
      : '';
    const email = normalizeEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';

    // Flusso opzionale con codice / token firmato rilasciato da admin
    if ((action === 'token' || action === 'token_login') || (accessToken && !email && !password)) {
      const rateCheck = rateLimiter.check(clientIp, '', nowMs);
      if (!rateCheck.allowed) {
        res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
        return sendJson(res, 429, {
          authenticated: false,
          error: 'Troppi tentativi di accesso. Riprova tra qualche minuto.',
          code: 'RATE_LIMITED'
        });
      }
      const tokenCheck = verifyClientToken(accessToken, tokenSecret, nowMs);
      if (!tokenCheck.ok) {
        rateLimiter.recordFailure(clientIp, '', nowMs);
        return sendJson(res, 401, {
          authenticated: false,
          error: 'Credenziali o codice di accesso non validi',
          code: 'INVALID_CREDENTIALS'
        });
      }
      const devClientCode = cleanId(env.PRI_DEVELOPER_CLIENT_CODE || DEFAULT_DEVELOPER_CLIENT_CODE) || DEFAULT_DEVELOPER_CLIENT_CODE;
      const remainingSec = Math.max(60, Math.floor((tokenCheck.exp - nowMs) / 1000));
      res.setHeader('Set-Cookie', formatSessionCookie(accessToken, remainingSec));
      return sendJson(res, 200, {
        authenticated: true,
        clientCode: tokenCheck.clientCode,
        role: tokenCheck.clientCode === devClientCode ? 'developer' : 'client',
        redirectTo: '/stato-cantiere'
      });
    }

    // Controllo rate-limit anti brute-force per IP e (IP, email)
    const rateCheck = rateLimiter.check(clientIp, email, nowMs);
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
      return sendJson(res, 429, {
        authenticated: false,
        error: 'Troppi tentativi di accesso. Riprova tra qualche minuto.',
        code: 'RATE_LIMITED'
      });
    }

    const devEmail = normalizeEmail(env.DEVELOPER_USER_EMAIL || DEFAULT_DEVELOPER_EMAIL);
    const devHash = (env.PRI_DEVELOPER_PASSWORD_HASH || '').trim();
    const devClientCode = cleanId(env.PRI_DEVELOPER_CLIENT_CODE || DEFAULT_DEVELOPER_CLIENT_CODE) || DEFAULT_DEVELOPER_CLIENT_CODE;
    const sbState = hasSupabaseConfig(env);
    const hasClientLookup = typeof deps.findClientByEmail === 'function' || sbState.configured;

    if (!devHash && !hasClientLookup) {
      console.error('[pri-auth] Nessun archivio credenziali configurato (PRI_DEVELOPER_PASSWORD_HASH e Supabase assenti)');
      return sendJson(res, 503, {
        authenticated: false,
        error: 'Servizio di autenticazione non configurato',
        code: 'AUTH_STORE_UNAVAILABLE'
      });
    }

    if (!email || !password || password.length > MAX_PASSWORD_LEN) {
      runDummyScryptCheck('invalid-placeholder');
      rateLimiter.recordFailure(clientIp, email, nowMs);
      return sendJson(res, 401, {
        authenticated: false,
        error: 'Credenziali non valide',
        code: 'INVALID_CREDENTIALS'
      });
    }

    let matchedAccount = null;

    // 1. Verifica account Developer da env Vercel (non cade su Supabase se devHash e' configurato)
    if (devEmail && email === devEmail && devHash) {
      if (!parseScryptHash(devHash)) {
        console.error('[pri-auth] PRI_DEVELOPER_PASSWORD_HASH ha un formato scrypt non valido');
        return sendJson(res, 503, {
          authenticated: false,
          error: 'Servizio di autenticazione non configurato',
          code: 'AUTH_STORE_UNAVAILABLE'
        });
      }
      if (verifyPasswordHash(password, devHash)) {
        matchedAccount = {
          clientCode: devClientCode,
          role: 'developer'
        };
      }
    } else if (hasClientLookup || sbState.partial) {
      // 2. Verifica account cliente su Supabase `pri_clients`
      let clientRow = null;
      try {
        if (typeof deps.findClientByEmail === 'function') {
          clientRow = await deps.findClientByEmail(email);
        } else {
          clientRow = await findSupabaseClientByEmail(email, env, deps.fetchImpl || globalThis.fetch);
        }
      } catch (err) {
        console.error('[pri-auth] Errore lookup account:', err && err.message);
        return sendJson(res, (err && err.statusCode) || 503, {
          authenticated: false,
          error: 'Servizio di autenticazione temporaneamente non disponibile',
          code: 'AUTH_STORE_UNAVAILABLE'
        });
      }

      if (clientRow && clientRow.passwordHash && clientRow.clientCode) {
        if (!parseScryptHash(clientRow.passwordHash)) {
          console.error('[pri-auth] Hash password malformato in pri_clients per clientCode:', clientRow.clientCode);
          runDummyScryptCheck(password);
        } else if (verifyPasswordHash(password, clientRow.passwordHash)) {
          matchedAccount = {
            clientCode: cleanId(clientRow.clientCode),
            role: 'client'
          };
        }
      } else {
        // Tempo costante anche per account inesistente o privo di password_hash
        runDummyScryptCheck(password);
      }
    } else {
      if (env.VERCEL === '1' || env.VERCEL_ENV === 'production') {
        console.warn('[pri-auth] Store clienti Supabase non configurato in produzione: login cliente non disponibile');
      }
      runDummyScryptCheck(password);
    }

    if (!matchedAccount || !matchedAccount.clientCode) {
      rateLimiter.recordFailure(clientIp, email, nowMs);
      return sendJson(res, 401, {
        authenticated: false,
        error: 'Credenziali non valide',
        code: 'INVALID_CREDENTIALS'
      });
    }

    rateLimiter.reset(clientIp, email);
    const sessionToken = signClientToken(
      matchedAccount.clientCode,
      tokenSecret,
      DEFAULT_SESSION_TTL_SECONDS,
      nowMs
    );

    res.setHeader('Set-Cookie', formatSessionCookie(sessionToken, DEFAULT_SESSION_TTL_SECONDS));
    return sendJson(res, 200, {
      authenticated: true,
      clientCode: matchedAccount.clientCode,
      role: matchedAccount.role,
      redirectTo: '/stato-cantiere'
    });
  };
}

const handler = createAuthHandler();
handler.createAuthHandler = createAuthHandler;

module.exports = handler;
module.exports.createAuthHandler = createAuthHandler;
