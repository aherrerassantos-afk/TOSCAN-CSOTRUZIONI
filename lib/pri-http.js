'use strict';

const DEFAULT_MAX_BODY_BYTES = 16384; // 16 KiB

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
    const rawVal = seg.slice(idx + 1).trim();
    try {
      map.set(k, decodeURIComponent(rawVal));
    } catch (_) {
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
  const vercelXff = getHeaderCaseInsensitive(req.headers, 'x-vercel-forwarded-for');
  if (vercelXff) {
    const first = vercelXff.split(',')[0].trim();
    if (first) return first;
  }
  const realIp = getHeaderCaseInsensitive(req.headers, 'x-real-ip').trim();
  if (realIp) return realIp;
  if (req && req.socket && req.socket.remoteAddress) return String(req.socket.remoteAddress);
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

function isAllowedHostOrOrigin(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'toscancostruzioni.it' ||
    h.endsWith('.toscancostruzioni.it') ||
    h.endsWith('.vercel.app') ||
    isLocalHostname(h);
}

function resolveRequestOrigin(req) {
  const originHeader = getHeaderCaseInsensitive(req.headers, 'origin').trim();
  if (originHeader) {
    try {
      const u = new URL(originHeader);
      if (
        isAllowedHostOrOrigin(u.hostname) &&
        (u.protocol === 'https:' || (u.protocol === 'http:' && isLocalHostname(u.hostname)))
      ) {
        return u.origin;
      }
    } catch (_) {}
  }
  const host = getHeaderCaseInsensitive(req.headers, 'host').trim();
  if (host) {
    const hostName = host.split(':')[0].toLowerCase();
    if (isAllowedHostOrOrigin(hostName)) {
      const proto = isLocalHostname(hostName) ? 'http' : 'https';
      return `${proto}://${host}`;
    }
  }
  return 'https://toscancostruzioni.it';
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

async function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      const buf = Buffer.from(req.body, 'utf8');
      if (buf.length > maxBytes) {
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
      if (Buffer.byteLength(JSON.stringify(req.body), 'utf8') > maxBytes) {
        const err = new Error('Payload troppo grande');
        err.statusCode = 413;
        throw err;
      }
      return req.body;
    }
  }

  let rawBuf;
  if (Buffer.isBuffer(req.rawBody)) {
    if (req.rawBody.length > maxBytes) {
      const err = new Error('Payload troppo grande');
      err.statusCode = 413;
      throw err;
    }
    rawBuf = req.rawBody;
  } else if (typeof req.rawBody === 'string') {
    const buf = Buffer.from(req.rawBody, 'utf8');
    if (buf.length > maxBytes) {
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
      if (total > maxBytes) {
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

module.exports = {
  sendJson,
  getHeaderCaseInsensitive,
  parseCookies,
  extractClientToken,
  extractClientIp,
  resolveRequestOrigin,
  isSameOriginPost,
  readJsonBody
};
