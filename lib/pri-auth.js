'use strict';

const crypto = require('crypto');
const { cleanId, cleanText } = require('./pri-stripe-ledger');

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const MAX_PASSWORD_LEN = 1024;
const FETCH_TIMEOUT_MS = 8000;
const DEFAULT_DEVELOPER_EMAIL = 'aherreras.santos@gmail.com';
const DEFAULT_DEVELOPER_CLIENT_CODE = 'DEV-ADMIN';

// Hash fittizio precomputato per eseguire scrypt anche su email inesistenti (anti-timing user enumeration)
const DUMMY_SCRYPT_HASH = hashPassword('dummy_constant_time_padding_toscan_2026');

const EMAIL_RE = /^[a-z0-9.!#$%&'+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const DIGITS_RE = /^\d+$/;

function normalizeEmail(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 254) return '';
  if (!EMAIL_RE.test(trimmed)) return '';
  return trimmed;
}

function hashPassword(password, saltBuf) {
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LEN) {
    throw new Error('Password non valida per hashing scrypt');
  }
  const salt = Buffer.isBuffer(saltBuf) ? saltBuf : crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

function parseScryptHash(storedHash) {
  if (typeof storedHash !== 'string') return null;
  const trimmed = storedHash.trim();
  const parts = trimmed.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  if (!DIGITS_RE.test(parts[1]) || !DIGITS_RE.test(parts[2]) || !DIGITS_RE.test(parts[3])) {
    return null;
  }
  if (!B64URL_RE.test(parts[4]) || !B64URL_RE.test(parts[5])) {
    return null;
  }

  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (
    !Number.isSafeInteger(N) || N < 1024 || N > 131072 || (N & (N - 1)) !== 0 ||
    !Number.isSafeInteger(r) || r < 1 || r > 32 ||
    !Number.isSafeInteger(p) || p < 1 || p > 16
  ) {
    return null;
  }

  // Impedisce di superare SCRYPT_MAXMEM (64 MiB) anche con parametri formalmente validi
  if (128 * N * (r + 2) > SCRYPT_MAXMEM) {
    return null;
  }

  const salt = Buffer.from(parts[4], 'base64url');
  const expected = Buffer.from(parts[5], 'base64url');
  if (salt.length < 8 || expected.length < 16 || expected.length > 128) {
    return null;
  }
  return { N, r, p, salt, expected };
}

function verifyPasswordHash(password, storedHash) {
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LEN) {
    return false;
  }
  const parsed = parseScryptHash(storedHash);
  if (!parsed) return false;
  try {
    const derived = crypto.scryptSync(password, parsed.salt, parsed.expected.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: SCRYPT_MAXMEM
    });
    if (derived.length !== parsed.expected.length) return false;
    return crypto.timingSafeEqual(derived, parsed.expected);
  } catch (err) {
    console.error('[pri-auth] Errore scrypt verify:', err && err.message);
    return false;
  }
}

function runDummyScryptCheck(password) {
  const safePw = typeof password === 'string' && password.length > 0 && password.length <= MAX_PASSWORD_LEN
    ? password
    : 'invalid-password-placeholder';
  verifyPasswordHash(safePw, DUMMY_SCRYPT_HASH);
}

function escapeIlikeLiteral(val) {
  return String(val)
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_')
    .replace(/\*/g, '\\*');
}

function hasSupabaseConfig(env = process.env) {
  const sbUrl = (env.SUPABASE_URL || '').trim();
  const sbKey = (env.SUPABASE_SERVICE_KEY || env.SUPABASE_SECRET_KEY || env.SUPABASE_KEY || '').trim();
  return { sbUrl, sbKey, configured: Boolean(sbUrl && sbKey), partial: Boolean((sbUrl && !sbKey) || (!sbUrl && sbKey)) };
}

async function findSupabaseClientByEmail(email, env = process.env, fetchImpl = globalThis.fetch) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail) return null;

  const { sbUrl, sbKey, configured, partial } = hasSupabaseConfig(env);
  if (partial) {
    const err = new Error('Configurazione Supabase incompleta (manca URL o chiave server)');
    err.statusCode = 503;
    throw err;
  }
  if (!configured) {
    if (env.VERCEL === '1' || env.VERCEL_ENV === 'production') {
      const err = new Error('SUPABASE_URL e SUPABASE_SERVICE_KEY non configurate in produzione');
      err.statusCode = 503;
      throw err;
    }
    return null;
  }
  if (typeof fetchImpl !== 'function') {
    const err = new Error('Client HTTP fetch non disponibile per lookup Supabase');
    err.statusCode = 503;
    throw err;
  }

  const baseUrl = sbUrl.replace(/\/+$/, '');
  const pattern = escapeIlikeLiteral(cleanEmail);
  const url = `${baseUrl}/rest/v1/pri_clients?email=ilike.${encodeURIComponent(pattern)}&select=client_code,client_name,email,password_hash&limit=5`;
  const res = await fetchImpl(url, {
    method: 'GET',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      apikey: sbKey,
      Authorization: `Bearer ${sbKey}`,
      'Content-Type': 'application/json'
    }
  });
  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    const err = new Error(`Supabase REST ${res.status}: ${errTxt.slice(0, 200)}`);
    err.statusCode = 503;
    throw err;
  }
  const rows = await res.json();
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const exact = rows.find(r => r && typeof r.email === 'string' && r.email.trim().toLowerCase() === cleanEmail);
  if (!exact || !cleanId(exact.client_code)) return null;

  return {
    clientCode: cleanId(exact.client_code),
    clientName: cleanText(exact.client_name || exact.client_code, 120),
    email: cleanEmail,
    passwordHash: typeof exact.password_hash === 'string' ? exact.password_hash.trim() : '',
    role: 'client'
  };
}

function createMemoryRateLimiter({
  windowMs = 15 * 60 * 1000,
  maxFailures = 5,
  maxIpFailures = 15,
  maxEntries = 5000
} = {}) {
  const buckets = new Map();

  function prune(nowMs) {
    if (buckets.size < maxEntries) return;
    for (const [k, entry] of buckets.entries()) {
      if (entry.resetAt <= nowMs) buckets.delete(k);
    }
    while (buckets.size >= maxEntries) {
      const firstKey = buckets.keys().next().value;
      if (firstKey === undefined) break;
      buckets.delete(firstKey);
    }
  }

  // Bucket per IP e per (IP, email): evita DoS di blocco globale sull'account da IP spoofati
  function getKeys(ip, email) {
    const cleanIp = String(ip || 'unknown').slice(0, 80);
    const keys = [{ key: `ip:${cleanIp}`, limit: maxIpFailures }];
    if (email) {
      keys.push({ key: `acct:${cleanIp}:${email}`, limit: maxFailures });
    }
    return keys;
  }

  return {
    check(ip, email, nowMs = Date.now()) {
      let blockedUntil = 0;
      for (const { key, limit } of getKeys(ip, email)) {
        const entry = buckets.get(key);
        if (!entry) continue;
        if (entry.resetAt <= nowMs) {
          buckets.delete(key);
          continue;
        }
        if (entry.count >= limit) {
          blockedUntil = Math.max(blockedUntil, entry.resetAt);
        }
      }
      if (blockedUntil > nowMs) {
        return {
          allowed: false,
          retryAfterSec: Math.max(1, Math.ceil((blockedUntil - nowMs) / 1000))
        };
      }
      return { allowed: true, retryAfterSec: 0 };
    },
    recordFailure(ip, email, nowMs = Date.now()) {
      prune(nowMs);
      for (const { key } of getKeys(ip, email)) {
        const prev = buckets.get(key);
        if (!prev || prev.resetAt <= nowMs) {
          buckets.set(key, { count: 1, resetAt: nowMs + windowMs });
        } else {
          prev.count += 1;
        }
      }
    },
    reset(ip, email) {
      const cleanIp = String(ip || 'unknown').slice(0, 80);
      if (email) {
        buckets.delete(`acct:${cleanIp}:${email}`);
      }
    }
  };
}

function formatSessionCookie(token, maxAgeSeconds = 86400) {
  const safeMaxAge = Math.max(60, Math.floor(Number(maxAgeSeconds) || 86400));
  return `tc_pri_token=${encodeURIComponent(token)}; Path=/; Max-Age=${safeMaxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function formatClearSessionCookie() {
  return 'tc_pri_token=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax';
}

module.exports = {
  DEFAULT_DEVELOPER_EMAIL,
  DEFAULT_DEVELOPER_CLIENT_CODE,
  MAX_PASSWORD_LEN,
  normalizeEmail,
  hashPassword,
  parseScryptHash,
  verifyPasswordHash,
  runDummyScryptCheck,
  hasSupabaseConfig,
  findSupabaseClientByEmail,
  createMemoryRateLimiter,
  formatSessionCookie,
  formatClearSessionCookie
};
