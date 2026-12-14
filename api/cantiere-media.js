'use strict';

const {
  verifyClientToken
} = require('../lib/pri-stripe-ledger');

const PHOTO_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ALLOWED_MEDIA_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp'
]);
const ALLOWED_UPSTREAM_HOSTS = new Set([
  'smartsbookings.com',
  'www.smartsbookings.com'
]);
const UPSTREAM_TIMEOUT_MS = 8000;
const MAX_MEDIA_BYTES = 15 * 1024 * 1024; // 15 MiB

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store');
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
      map.set(k, rawVal);
    }
  }
  return map;
}

/**
 * Estrae il token esclusivamente da header `Authorization: Bearer ...` o cookie `tc_pri_token`.
 */
function extractClientToken(req) {
  const auth = getHeaderCaseInsensitive(req.headers, 'authorization').trim();
  if (/^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  const cookies = parseCookies(getHeaderCaseInsensitive(req.headers, 'cookie'));
  return (cookies.get('tc_pri_token') || '').trim();
}

/**
 * Valida SMARTSBOOKINGS_API_URL con allowlist rigorosa anti-SSRF:
 * solo https://smartsbookings.com o https://www.smartsbookings.com senza porte, credenziali, query o path arbitrari.
 */
function parseSafeUpstreamBase(rawUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    return {
      ok: false,
      code: 'MISSING_SYNC_URL',
      error: 'SMARTSBOOKINGS_API_URL non configurata'
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return {
      ok: false,
      code: 'INVALID_SYNC_URL',
      error: 'SMARTSBOOKINGS_API_URL non valida'
    };
  }

  const hostLower = parsed.hostname.toLowerCase();
  const hasExplicitPortInInput = /^https:\/\/[^/?#]+:\d+/i.test(trimmed);
  if (
    parsed.protocol !== 'https:' ||
    !ALLOWED_UPSTREAM_HOSTS.has(hostLower) ||
    parsed.port !== '' ||
    hasExplicitPortInInput ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return {
      ok: false,
      code: 'DISALLOWED_SYNC_URL',
      error: 'SMARTSBOOKINGS_API_URL non ammessa dalla policy anti-SSRF'
    };
  }

  return {
    ok: true,
    origin: `https://${hostLower}`
  };
}

function cleanText(val, maxLen = 200) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

function extractSafePhotoId(candidateId, candidateUrl) {
  if (typeof candidateId === 'string') {
    const trimmed = candidateId.trim();
    if (PHOTO_ID_RE.test(trimmed)) return trimmed;
  }
  if (typeof candidateUrl === 'string' && candidateUrl.trim()) {
    try {
      const u = new URL(candidateUrl.trim(), 'https://smartsbookings.com');
      const qp = (u.searchParams.get('photoId') || '').trim();
      if (PHOTO_ID_RE.test(qp)) return qp;
      const segs = u.pathname.split('/').filter(Boolean);
      const lastSeg = segs.length > 0 ? segs[segs.length - 1].trim() : '';
      if (PHOTO_ID_RE.test(lastSeg)) return lastSeg;
    } catch (_) {
      return '';
    }
  }
  return '';
}

function toSameOriginMediaUrl(photoId) {
  return `/api/cantiere-media?photoId=${encodeURIComponent(photoId)}`;
}

function normalizeProjectList(payload) {
  const rawList = Array.isArray(payload)
    ? payload
    : (payload && Array.isArray(payload.projects)
      ? payload.projects
      : (payload && Array.isArray(payload.items) ? payload.items : []));

  const normalized = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;

    const rawPhotos = Array.isArray(item.photos) ? item.photos : [];
    const mappedPhotos = [];
    for (const ph of rawPhotos) {
      if (!ph || typeof ph !== 'object') continue;
      const pid = extractSafePhotoId(ph.photoId || ph.id, ph.url);
      if (!pid) continue;
      mappedPhotos.push({
        id: pid,
        photoId: pid,
        url: toSameOriginMediaUrl(pid),
        salPhase: cleanText(String(ph.salPhase || ph.phase || ''), 40),
        caption: cleanText(String(ph.caption || ph.title || ph.description || ''), 240),
        takenAt: cleanText(String(ph.takenAt || ph.shotAt || ph.createdAt || ''), 40)
      });
    }

    const coverPid = extractSafePhotoId(
      item.coverPhotoId || item.coverImageId,
      item.coverUrl
    ) || (mappedPhotos[0] ? mappedPhotos[0].photoId : '');

    normalized.push({
      id: cleanText(String(item.id || ''), 80),
      projectCode: cleanText(String(item.projectCode || item.code || item.projectId || ''), 80),
      title: cleanText(String(item.title || item.name || item.projectName || 'Cantiere Toscan'), 140),
      location: cleanText(String(item.location || item.city || ''), 120),
      salPhase: cleanText(String(item.salPhase || item.currentSalPhase || ''), 40),
      status: cleanText(String(item.status || ''), 60),
      coverPhotoId: coverPid || null,
      coverUrl: coverPid ? toSameOriginMediaUrl(coverPid) : null,
      photos: mappedPhotos
    });
  }
  return normalized;
}

function isTimeoutError(err) {
  if (!err) return false;
  return err.name === 'TimeoutError' ||
    err.name === 'AbortError' ||
    err.code === 'ABORT_ERR' ||
    err.code === 'ETIMEDOUT';
}

function cancelUpstreamBody(upstreamRes) {
  if (upstreamRes && upstreamRes.body && typeof upstreamRes.body.cancel === 'function') {
    try {
      const p = upstreamRes.body.cancel();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) {}
  }
}

function setBinaryMediaHeaders(res, mime) {
  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Content-Security-Policy', "default-src 'none'");
}

async function pipeUpstreamBytes(upstreamRes, res, mime, logContext) {
  if (upstreamRes.body && typeof upstreamRes.body.getReader === 'function' && typeof res.write === 'function') {
    const reader = upstreamRes.body.getReader();
    let totalBytes = 0;
    let headerSent = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        totalBytes += buf.length;
        if (totalBytes > MAX_MEDIA_BYTES) {
          try { await reader.cancel(); } catch (_) {}
          if (!headerSent) {
            return { ok: false, status: 502, code: 'MEDIA_TOO_LARGE', error: 'Immagine oltre limite consentito' };
          }
          console.error('[cantiere-media] Stream interrotto per superamento MAX_MEDIA_BYTES:', logContext);
          if (typeof res.destroy === 'function') res.destroy();
          else res.end();
          return { ok: false, abortedAfterHeaders: true };
        }
        if (!headerSent) {
          setBinaryMediaHeaders(res, mime);
          res.statusCode = 200;
          headerSent = true;
        }
        res.write(buf);
      }
      if (!headerSent) {
        setBinaryMediaHeaders(res, mime);
        res.statusCode = 200;
      }
      res.end();
      return { ok: true };
    } catch (err) {
      try { await reader.cancel(); } catch (_) {}
      console.error('[cantiere-media] Errore lettura stream media:', {
        ...logContext,
        headerSent,
        error: err && err.message
      });
      if (headerSent) {
        if (typeof res.destroy === 'function') res.destroy();
        else if (!res.writableEnded) res.end();
        return { ok: false, abortedAfterHeaders: true };
      }
      const timeout = isTimeoutError(err);
      return {
        ok: false,
        status: timeout ? 504 : 502,
        code: timeout ? 'UPSTREAM_TIMEOUT' : 'STREAM_ERROR',
        error: timeout ? 'Timeout durante lo streaming media' : 'Errore durante lo streaming media'
      };
    }
  }

  let ab;
  try {
    ab = await upstreamRes.arrayBuffer();
  } catch (err) {
    console.error('[cantiere-media] Errore lettura buffer media:', {
      ...logContext,
      error: err && err.message
    });
    const timeout = isTimeoutError(err);
    return {
      ok: false,
      status: timeout ? 504 : 502,
      code: timeout ? 'UPSTREAM_TIMEOUT' : 'STREAM_ERROR',
      error: timeout ? 'Timeout durante lo streaming media' : 'Errore durante lo streaming media'
    };
  }
  const buf = Buffer.from(ab);
  if (buf.length > MAX_MEDIA_BYTES) {
    return { ok: false, status: 502, code: 'MEDIA_TOO_LARGE', error: 'Immagine oltre limite consentito' };
  }
  setBinaryMediaHeaders(res, mime);
  res.statusCode = 200;
  res.end(buf);
  return { ok: true };
}

function createCantiereMediaHandler(deps = {}) {
  return async function cantiereMediaHandler(req, res) {
    if (String(req.method || '').toUpperCase() !== 'GET') {
      res.setHeader('Allow', 'GET');
      return sendJson(res, 405, { error: 'Metodo non consentito' });
    }

    const env = deps.env || process.env;

    let reqUrl;
    try {
      reqUrl = new URL(req.url || '/api/cantiere-media', 'https://toscancostruzioni.it');
    } catch (_) {
      return sendJson(res, 400, { error: 'URL richiesta non valido' });
    }

    const tokenSecret = (env.PRI_CLIENT_TOKEN_SECRET || '').trim();
    const token = extractClientToken(req);
    const nowMs = typeof deps.nowMs === 'function' ? deps.nowMs() : Date.now();
    const tokenCheck = verifyClientToken(token, tokenSecret, nowMs);

    if (!tokenCheck.ok) {
      return sendJson(res, tokenCheck.status || 401, {
        authenticated: false,
        error: tokenCheck.error,
        code: tokenCheck.code
      });
    }

    const upstreamBase = parseSafeUpstreamBase(env.SMARTSBOOKINGS_API_URL);
    if (!upstreamBase.ok) {
      return sendJson(res, 503, {
        authenticated: true,
        available: false,
        error: upstreamBase.error,
        code: upstreamBase.code
      });
    }

    const syncSecret = (typeof env.TOSCAN_CANTIERE_SYNC_SECRET === 'string' && env.TOSCAN_CANTIERE_SYNC_SECRET.trim())
      ? env.TOSCAN_CANTIERE_SYNC_SECRET.trim()
      : (typeof env.INTERPROJECT_SYNC_SECRET === 'string' ? env.INTERPROJECT_SYNC_SECRET.trim() : '');
    if (!syncSecret) {
      return sendJson(res, 503, {
        authenticated: true,
        available: false,
        error: 'INTERPROJECT_SYNC_SECRET non configurato',
        code: 'MISSING_SYNC_SECRET'
      });
    }

    // Anti-IDOR stretto: usa esclusivamente tokenCheck.clientCode dal token verificato
    const verifiedClientCode = tokenCheck.clientCode;
    const fetchImpl = deps.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      return sendJson(res, 503, {
        authenticated: true,
        available: false,
        error: 'Client HTTP non disponibile',
        code: 'FETCH_UNAVAILABLE'
      });
    }

    const hasPhotoId = reqUrl.searchParams.has('photoId');
    if (hasPhotoId) {
      const photoId = (reqUrl.searchParams.get('photoId') || '').trim();
      if (!PHOTO_ID_RE.test(photoId)) {
        return sendJson(res, 400, {
          authenticated: true,
          error: 'Formato photoId non valido',
          code: 'INVALID_PHOTO_ID'
        });
      }

      const targetUrl = `${upstreamBase.origin}/api/sync/toscan-media/${encodeURIComponent(photoId)}?clientCode=${encodeURIComponent(verifiedClientCode)}`;
      let upstreamRes;
      try {
        upstreamRes = await fetchImpl(targetUrl, {
          method: 'GET',
          headers: {
            'x-interproject-secret': syncSecret
          },
          redirect: 'error',
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
        });
      } catch (err) {
        const status = isTimeoutError(err) ? 504 : 502;
        console.error('[cantiere-media] Errore fetch foto cantiere:', {
          clientCode: verifiedClientCode,
          photoId,
          status,
          error: err && err.message
        });
        return sendJson(res, status, {
          authenticated: true,
          error: status === 504
            ? 'Timeout nel recupero foto cantiere'
            : 'Errore di rete nel recupero foto cantiere',
          code: status === 504 ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR'
        });
      }

      if (!upstreamRes || !upstreamRes.ok) {
        cancelUpstreamBody(upstreamRes);
        const st = upstreamRes && upstreamRes.status === 404
          ? 404
          : (upstreamRes && upstreamRes.status === 403 ? 403 : 502);
        console.error('[cantiere-media] Risposta non-ok upstream foto:', {
          clientCode: verifiedClientCode,
          photoId,
          upstreamStatus: upstreamRes && upstreamRes.status
        });
        return sendJson(res, st, {
          authenticated: true,
          error: st === 404 ? 'Foto non trovata' : 'Impossibile recuperare la foto richiesta',
          code: st === 404 ? 'MEDIA_NOT_FOUND' : 'UPSTREAM_ERROR'
        });
      }

      const rawContentType = (upstreamRes.headers && typeof upstreamRes.headers.get === 'function')
        ? String(upstreamRes.headers.get('content-type') || '')
        : '';
      const mime = rawContentType.split(';')[0].trim().toLowerCase();
      if (!ALLOWED_MEDIA_MIME_TYPES.has(mime)) {
        cancelUpstreamBody(upstreamRes);
        console.error('[cantiere-media] MIME upstream non consentito:', {
          clientCode: verifiedClientCode,
          photoId,
          mime
        });
        return sendJson(res, 502, {
          authenticated: true,
          error: 'Tipo media upstream non consentito',
          code: 'DISALLOWED_MEDIA_TYPE'
        });
      }

      const rawContentLength = (upstreamRes.headers && typeof upstreamRes.headers.get === 'function')
        ? Number(upstreamRes.headers.get('content-length') || 0)
        : 0;
      if (Number.isFinite(rawContentLength) && rawContentLength > MAX_MEDIA_BYTES) {
        cancelUpstreamBody(upstreamRes);
        return sendJson(res, 502, {
          authenticated: true,
          error: 'Immagine oltre limite consentito',
          code: 'MEDIA_TOO_LARGE'
        });
      }

      try {
        const streamed = await pipeUpstreamBytes(upstreamRes, res, mime, {
          clientCode: verifiedClientCode,
          photoId
        });
        if (!streamed.ok && !streamed.abortedAfterHeaders && !res.writableEnded && !res.headersSent) {
          return sendJson(res, streamed.status || 502, {
            authenticated: true,
            error: streamed.error,
            code: streamed.code
          });
        }
      } catch (err) {
        console.error('[cantiere-media] Eccezione streaming media:', {
          clientCode: verifiedClientCode,
          photoId,
          headersSent: Boolean(res.headersSent),
          error: err && err.message
        });
        if (!res.writableEnded && !res.headersSent) {
          const timeout = isTimeoutError(err);
          return sendJson(res, timeout ? 504 : 502, {
            authenticated: true,
            error: timeout ? 'Timeout durante lo streaming media' : 'Errore durante lo streaming media',
            code: timeout ? 'UPSTREAM_TIMEOUT' : 'STREAM_ERROR'
          });
        }
        if (!res.writableEnded) {
          if (typeof res.destroy === 'function') res.destroy();
          else res.end();
        }
      }
      return;
    }

    // Modalità JSON: elenco progetti e foto reali mappati al proxy same-origin
    const projectsUrl = `${upstreamBase.origin}/api/sync/toscan-projects?clientCode=${encodeURIComponent(verifiedClientCode)}`;
    let upstreamRes;
    try {
      upstreamRes = await fetchImpl(projectsUrl, {
        method: 'GET',
        headers: {
          'x-interproject-secret': syncSecret,
          'accept': 'application/json'
        },
        redirect: 'error',
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
      });
    } catch (err) {
      const status = isTimeoutError(err) ? 504 : 502;
      console.error('[cantiere-media] Errore fetch progetti SmartsBookings:', {
        clientCode: verifiedClientCode,
        status,
        error: err && err.message
      });
      return sendJson(res, status, {
        authenticated: true,
        available: false,
        error: status === 504
          ? 'Timeout collegamento SmartsBookings'
          : 'Errore collegamento SmartsBookings',
        code: status === 504 ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR'
      });
    }

    if (!upstreamRes || !upstreamRes.ok) {
      cancelUpstreamBody(upstreamRes);
      console.error('[cantiere-media] Risposta non-ok progetti SmartsBookings:', {
        clientCode: verifiedClientCode,
        upstreamStatus: upstreamRes && upstreamRes.status
      });
      return sendJson(res, 502, {
        authenticated: true,
        available: false,
        error: 'Servizio foto SmartsBookings non disponibile',
        code: 'UPSTREAM_ERROR'
      });
    }

    let payload;
    try {
      payload = await upstreamRes.json();
    } catch (err) {
      const timeout = isTimeoutError(err);
      console.error('[cantiere-media] Errore parsing JSON SmartsBookings:', {
        clientCode: verifiedClientCode,
        timeout,
        error: err && err.message
      });
      return sendJson(res, timeout ? 504 : 502, {
        authenticated: true,
        available: false,
        error: timeout ? 'Timeout lettura risposta SmartsBookings' : 'Risposta JSON SmartsBookings non valida',
        code: timeout ? 'UPSTREAM_TIMEOUT' : 'INVALID_UPSTREAM_JSON'
      });
    }

    const hasProjectArray = Array.isArray(payload) ||
      Boolean(payload && typeof payload === 'object' && (Array.isArray(payload.projects) || Array.isArray(payload.items)));
    const hasUpstreamAppError = Boolean(payload && typeof payload === 'object' && !Array.isArray(payload) && (payload.ok === false || payload.error));
    if (hasUpstreamAppError || !hasProjectArray) {
      console.error('[cantiere-media] Payload upstream anomalo pur con HTTP 200:', {
        clientCode: verifiedClientCode,
        hasUpstreamAppError,
        hasProjectArray
      });
      return sendJson(res, 502, {
        authenticated: true,
        available: false,
        error: 'Risposta SmartsBookings non valida',
        code: 'INVALID_UPSTREAM_JSON'
      });
    }

    const projects = normalizeProjectList(payload);
    return sendJson(res, 200, {
      authenticated: true,
      available: true,
      clientCode: verifiedClientCode,
      projects
    });
  };
}

const handler = createCantiereMediaHandler();
handler.createCantiereMediaHandler = createCantiereMediaHandler;

module.exports = handler;
module.exports.createCantiereMediaHandler = createCantiereMediaHandler;
module.exports.parseSafeUpstreamBase = parseSafeUpstreamBase;
