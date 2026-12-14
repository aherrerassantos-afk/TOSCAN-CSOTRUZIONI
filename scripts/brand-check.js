#!/usr/bin/env node
'use strict';
/**
 * TOSCAN COSTRUZIONI · BLUEARROYO S.R.L.
 * brand:check — Wrapper sottile su shared/tooling/brand-check-rules.js + audit Regola Zero, CSP, SEO e Red Team
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SHARED_RULES_PATH = process.env.HOLDING_SHARED_RULES_PATH ||
  path.resolve(ROOT, '..', 'HOLDING ', 'shared', 'tooling', 'brand-check-rules.js');

if (!fs.existsSync(SHARED_RULES_PATH)) {
  console.error(`ERRORE FATALE: regole condivise non trovate in ${SHARED_RULES_PATH}`);
  process.exit(1);
}
const sharedRules = require(SHARED_RULES_PATH);
if (
  !sharedRules ||
  !sharedRules.HTML_RULES ||
  !sharedRules.UNICODE_EMOJI_RE ||
  typeof sharedRules.auditHtmlContent !== 'function' ||
  typeof sharedRules.auditCodeSecrets !== 'function'
) {
  console.error(`ERRORE FATALE: export incompleti in ${SHARED_RULES_PATH}`);
  process.exit(1);
}
const { HTML_RULES, UNICODE_EMOJI_RE, auditHtmlContent, auditCodeSecrets } = sharedRules;

const HOLDING_SHARED_BRAND_URL = 'https://palazzina-holding-blue-arroyo.vercel.app/shared/v1/brand';
const EMOJI_EXTRA_RE = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF\u231A-\u23FF\u2B50\u2B55\u203C\u2049\u20E3]/gu;
const LEGACY_BRAND_REF_RE = /(?:^|["'\/\s])src\/brand\//i;
const LEGACY_HOLDING_DIR_RE = /palazzina-holding\//i;
const EXTRA_ELECTRIC_BLUE_RE = /text-blue-|#1d4ed8/i;
const UNSAFE_DOM_RE = /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write\s*\(|\beval\s*\(|new\s+Function\s*\(/i;

const errors = [];
let checksRun = 0;

function fail(scope, msg) {
  errors.push(`[${scope}] ${msg}`);
}

function readTextSafe(absPath, scopeLabel) {
  try {
    return fs.readFileSync(absPath, 'utf8');
  } catch (err) {
    fail(scopeLabel, `Impossibile leggere il file: ${err.message}`);
    return null;
  }
}

function findEmojiMatches(txt) {
  const m1 = txt.match(new RegExp(UNICODE_EMOJI_RE.source, 'gu')) || [];
  const m2 = txt.match(EMOJI_EXTRA_RE) || [];
  return [...new Set([...m1, ...m2])];
}

function stripHtmlComments(html) {
  return html.replace(/<!--[\s\S]*?-->/g, '');
}

const htmlFiles = fs.readdirSync(ROOT).filter(f => f.endsWith('.html')).sort();
const cssFiles = fs.readdirSync(ROOT).filter(f => f.endsWith('.css')).sort();

// 0. Verifica sorgente unica Holding (assenza copie duplicate locali src/brand/ e legacy palazzina-holding/)
checksRun++;
if (fs.existsSync(path.join(ROOT, 'src', 'brand'))) {
  fail('shared/v1', 'Cartella duplicata src/brand/ ancora presente (usare solo out-call HOLDING shared/v1)');
}
checksRun++;
if (fs.existsSync(path.join(ROOT, 'palazzina-holding'))) {
  fail('legacy', 'Sottocartella legacy palazzina-holding/ ancora presente');
}

const brandLogoPages = new Set(['accedi.html', 'stato-cantiere.html']);
const sharedTokensPages = new Set(['accedi.html', 'stato-cantiere.html', 'data-room.html', 'foglio-lavori.html']);

const tokensLinkRe = new RegExp(
  `<link\\b[^>]*href=["']${HOLDING_SHARED_BRAND_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\/tokens\\.css["'][^>]*>`,
  'i'
);
const brandScriptRe = new RegExp(
  `<script\\b[^>]*src=["']${HOLDING_SHARED_BRAND_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\/brand-components\\.js["'][^>]*>`,
  'i'
);

// 1. Verifica HTML Toscan tramite regole condivise + regole specifiche Toscan
for (const file of htmlFiles) {
  const raw = readTextSafe(path.join(ROOT, file), file);
  if (raw === null) continue;
  const rawNoComments = stripHtmlComments(raw);
  checksRun++;

  if (LEGACY_BRAND_REF_RE.test(raw) || LEGACY_HOLDING_DIR_RE.test(raw)) {
    fail(file, 'Riferimento locale legacy src/brand/ o palazzina-holding/ ancora presente');
  }

  const titleMatch = raw.match(HTML_RULES.titleTagRe);
  if (!titleMatch || !titleMatch[1].trim()) {
    fail(file, 'Tag <title> mancante o vuoto');
  }
  if (HTML_RULES.electricBlueRe.test(raw) || EXTRA_ELECTRIC_BLUE_RE.test(raw)) {
    fail(file, 'Trovato colore blu elettrico fuori palette');
  }

  if (brandLogoPages.has(file)) {
    for (const err of auditHtmlContent(file, raw, {
      requireTokensCss: true,
      requireBrandComponents: true,
      requirePalazzoTitle: false
    })) {
      errors.push(err);
    }
    if (!brandScriptRe.test(rawNoComments)) {
      fail(file, 'Manca tag <script> out-call a HOLDING /shared/v1/brand/brand-components.js');
    }
  } else {
    if (!HTML_RULES.viewportRe.test(raw)) fail(file, 'Meta viewport privo di viewport-fit=cover');
    if (HTML_RULES.zoomBlockedRe.test(raw)) fail(file, 'Zoom bloccato nel meta viewport');
    if (!HTML_RULES.boxSizingRe.test(raw)) fail(file, 'Regola box-sizing: border-box mancante');
    if (HTML_RULES.brandBadgeForbiddenRe.test(raw)) fail(file, 'Trovato <div class="brand-badge"> vietato');
    if (HTML_RULES.cleaningCoForbiddenRe.test(raw)) fail(file, 'Testo vietato "Cleaning Co." rilevato');
  }

  if (sharedTokensPages.has(file) && !tokensLinkRe.test(rawNoComments)) {
    fail(file, 'Manca tag <link> out-call a HOLDING /shared/v1/brand/tokens.css');
  }

  // Controllo 100vw & overflow-x hidden su html/body (inclusi style inline su <html>/<body>)
  const styleBlocks = raw.match(/<style[\s\S]*?<\/style>/gi) || [];
  for (const sb of styleBlocks) {
    if (HTML_RULES.hundredVwRe.test(sb)) fail(file, 'Uso vietato di 100vw nei blocchi CSS');
    if (HTML_RULES.htmlBodyOverflowHiddenRe.test(sb) || /(?:html|body)[^{]*\{[^}]*overflow(?:-x)?\s*:\s*(?:hidden|clip)/i.test(sb)) {
      fail(file, 'Uso vietato di overflow/overflow-x hidden|clip su html o body');
    }
  }
  const htmlBodyTagMatches = raw.match(/<(?:html|body)\b[^>]*style=["'][^"']*["'][^>]*>/gi) || [];
  for (const tag of htmlBodyTagMatches) {
    if (/overflow(?:-x)?\s*:\s*(?:hidden|clip)|\b100vw\b/i.test(tag)) {
      fail(file, 'Uso vietato di overflow-x hidden|clip o 100vw nello style inline di html/body');
    }
  }

  // Regola Zero, Flow 2026 & Sicurezza DOM
  if (/da confermare/i.test(raw)) fail(file, 'Trovato segnaposto "da confermare" non risolto');
  const emojiMatches = findEmojiMatches(raw);
  if (emojiMatches.length) fail(file, `Trovate emoji Unicode vietate (${emojiMatches.slice(0, 5).join(' ')})`);
  if (/<select[\s>]/i.test(raw)) fail(file, 'Trovato elemento <select> grezzo vietato da Flow 2026');
  if (UNSAFE_DOM_RE.test(raw)) {
    fail(file, 'Trovato sink DOM non sicuro (innerHTML/eval/document.write)');
  }

  // Coerenza dati aziendali ufficiali Toscan Costruzioni & divieto localhost HTTP
  if (/60\s*°\s*C/i.test(raw)) fail(file, 'Trovata temperatura sanificazione obsoleta 60°C (ufficiale: 90°C)');
  if (/(?:penal[ei]|ritard|delay)[^.\n<]{0,60}(?:250\s*€|€\s*250)|250\s*€\/g|€\s*250\/day/i.test(raw)) {
    fail(file, 'Trovata penale obsoleta 250 € (ufficiale Task #34: 150 €/giorno max 5%)');
  }
  if (/IT06TOSCAN2005FI/i.test(raw)) fail(file, 'Trovata P.IVA storica non valida IT06TOSCAN2005FI');
  if (/http:\/\/localhost\b|localhost:3000/i.test(raw)) {
    fail(file, 'Trovato endpoint locale http://localhost non consentito in HTML');
  }
  if (/Via dell['’]?Agnolo|Corridoni/i.test(raw)) {
    fail(file, 'Trovato indirizzo operativo interno vietato su sito web');
  }

  const assetRefs = [...raw.matchAll(/(?:src|href)=["']\/?(assets\/[^"'?#]+)["']/gi)].map(m => m[1]);
  for (const rel of assetRefs) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs) || fs.statSync(abs).size === 0) {
      fail(file, `Asset mancante o vuoto su disco: ${rel}`);
    }
  }
}

// Verifica immagini core e dati societari in index.html
const indexRaw = readTextSafe(path.join(ROOT, 'index.html'), 'index.html') || '';
checksRun++;
for (const imgName of ['villa-firenze.jpg', 'casale-pietra.jpg', 'piano-nobile.jpg', 'interno-toscano.jpg', 'esploso-costruttivo.jpg', 'tavola-rilievo.jpg', 'artigiano.jpg']) {
  const abs = path.join(ROOT, 'assets', imgName);
  if (!fs.existsSync(abs) || fs.statSync(abs).size === 0) {
    fail('assets', `Immagine core mancante: assets/${imgName}`);
  }
}
if (!indexRaw.includes('07480210488') || !indexRaw.includes('Via Matteo Palmieri 20/R')) {
  fail('index.html', 'Dati societari ufficiali BLUEARROYO S.R.L. assenti');
}

// 2. Assenza crm.html pubblico
checksRun++;
if (fs.existsSync(path.join(ROOT, 'crm.html'))) {
  fail('crm.html', 'crm.html deve essere rimosso dal deploy pubblico');
}

// 3. Verifica CSS, JS e database/db.json
for (const css of cssFiles) {
  checksRun++;
  const raw = readTextSafe(path.join(ROOT, css), css);
  if (raw === null) continue;
  if (HTML_RULES.hundredVwRe.test(raw)) fail(css, 'Uso vietato di 100vw');
  if (HTML_RULES.htmlBodyOverflowHiddenRe.test(raw) || /(?:html|body)[^{]*\{[^}]*overflow(?:-x)?\s*:\s*(?:hidden|clip)/i.test(raw)) {
    fail(css, 'Uso vietato di overflow/overflow-x hidden|clip su html o body');
  }
  if (HTML_RULES.electricBlueRe.test(raw) || EXTRA_ELECTRIC_BLUE_RE.test(raw)) fail(css, 'Colore fuori palette trovato');
  if (LEGACY_BRAND_REF_RE.test(raw) || LEGACY_HOLDING_DIR_RE.test(raw)) fail(css, 'Riferimento legacy trovato');
  const cssEmojis = findEmojiMatches(raw);
  if (cssEmojis.length) fail(css, `Trovate emoji Unicode vietate in ${css}`);
}

for (const jsRel of ['app.js', 'dove-clicco.js']) {
  checksRun++;
  const jsRaw = readTextSafe(path.join(ROOT, jsRel), jsRel);
  if (jsRaw === null) continue;
  if (UNSAFE_DOM_RE.test(jsRaw)) fail(jsRel, `Uso non sicuro di sink DOM in ${jsRel}`);
  const jsEmojis = findEmojiMatches(jsRaw);
  if (jsEmojis.length) fail(jsRel, `Trovate emoji Unicode in ${jsRel}`);
  if (LEGACY_BRAND_REF_RE.test(jsRaw) || LEGACY_HOLDING_DIR_RE.test(jsRaw)) {
    fail(jsRel, `Riferimento legacy trovato in ${jsRel}`);
  }
  if (/http:\/\/localhost\b/i.test(jsRaw)) fail(jsRel, `Endpoint http://localhost in ${jsRel}`);
}

const dbJsonRaw = readTextSafe(path.join(ROOT, 'database/db.json'), 'database/db.json');
checksRun++;
if (dbJsonRaw !== null) {
  try {
    const dbObj = JSON.parse(dbJsonRaw);
    if (!dbObj || typeof dbObj !== 'object') {
      fail('database/db.json', 'Oggetto JSON radice mancante');
    } else {
      if (dbObj.azienda?.partita_iva !== '07480210488') fail('database/db.json', 'P.IVA non allineata a 07480210488');
      if (!Array.isArray(dbObj.progetti) || dbObj.progetti.length !== 0 || !Array.isArray(dbObj.lead) || dbObj.lead.length !== 0) {
        fail('database/db.json', 'database/db.json deve essere privo di dati fittizi (progetti/lead vuoti)');
      }
    }
  } catch (e) {
    fail('database/db.json', `JSON non valido: ${e.message}`);
  }
}

// 4. Verifica vercel.json (Security Headers, CSP out-call Holding, Rewrites, Noindex preview)
const vercelPath = path.join(ROOT, 'vercel.json');
checksRun++;
let vercelParsed = null;
let rewriteSet = new Set();
const vercelRaw = readTextSafe(vercelPath, 'vercel.json');
if (vercelRaw !== null) {
  try {
    const vc = JSON.parse(vercelRaw);
    if (!vc || typeof vc !== 'object') throw new Error('Oggetto JSON non valido');
    vercelParsed = vc;
    if (vc.routes) fail('vercel.json', 'Usa "rewrites" + "headers" senza "routes" legacy');
    const rewrites = Array.isArray(vc.rewrites) ? vc.rewrites : [];
    rewriteSet = new Set(rewrites.map(r => String(r && r.source || '').replace(/^\//, '')).filter(Boolean));
    for (const rw of rewrites) {
      const rawDest = String((rw && rw.destination) || '').trim();
      if (/^https:\/\/kfz8o2drcyghstil\.public\.blob\.vercel-storage\.com\/dossier\/[a-z0-9-]+\.pdf$/.test(rawDest)) {
        continue;
      }
      const dest = rawDest.replace(/^\//, '');
      if (!dest || !fs.existsSync(path.join(ROOT, dest))) {
        fail('vercel.json', `Rewrite ${rw && rw.source} punta a file inesistente: ${dest}`);
      }
    }
    const redirects = Array.isArray(vc.redirects) ? vc.redirects : [];
    for (const crmSrc of ['/crm', '/crm.html']) {
      const hasCrmRedirect = redirects.some(rd =>
        rd.source === crmSrc &&
        rd.destination === 'https://smartsbookings.com/admin/crm' &&
        (rd.permanent === true || rd.statusCode === 308 || rd.statusCode === 307)
      );
      if (!hasCrmRedirect) {
        fail('vercel.json', `Manca redirect 308/307 da ${crmSrc} verso https://smartsbookings.com/admin/crm`);
      }
    }
    const headerRules = Array.isArray(vc.headers) ? vc.headers : [];
    const allHeaders = headerRules.flatMap(h => h.headers || []).map(x => String(x.key || '').toLowerCase());
    for (const reqHdr of ['content-security-policy', 'x-frame-options', 'x-content-type-options', 'referrer-policy', 'permissions-policy']) {
      if (!allHeaders.includes(reqHdr)) fail('vercel.json', `Header di sicurezza mancante: ${reqHdr}`);
    }
    const cspHeaders = headerRules
      .flatMap(h => h.headers || [])
      .filter(x => String(x.key || '').toLowerCase() === 'content-security-policy');
    if (cspHeaders.length === 0) fail('vercel.json', 'Header Content-Security-Policy mancante');
    for (const cspHeader of cspHeaders) {
      const cspVal = String(cspHeader.value || '');
      if (/http:\/\/localhost/i.test(cspVal)) {
        fail('vercel.json', 'CSP di produzione non deve contenere endpoint http://localhost');
      }
      const directives = new Map();
      for (const seg of cspVal.split(';')) {
        const tokens = seg.trim().split(/\s+/).filter(Boolean);
        if (tokens.length > 0) directives.set(tokens[0].toLowerCase(), tokens.slice(1));
      }
      for (const dirName of ['script-src', 'style-src', 'img-src', 'connect-src']) {
        const vals = directives.get(dirName) || [];
        if (!vals.includes('https://palazzina-holding-blue-arroyo.vercel.app')) {
          fail('vercel.json', `CSP ${dirName} deve consentire esattamente https://palazzina-holding-blue-arroyo.vercel.app`);
        }
        if (vals.includes('*') || vals.includes('https:') || vals.some(v => v === '*.vercel.app' || v === 'https://*.vercel.app')) {
          fail('vercel.json', `CSP ${dirName} contiene wildcard non sicuro`);
        }
        if (dirName === 'script-src' && vals.includes("'unsafe-eval'")) {
          fail('vercel.json', "CSP script-src non deve consentire 'unsafe-eval'");
        }
      }
      if (!(directives.get('object-src') || []).includes("'none'")) {
        fail('vercel.json', "CSP object-src deve essere 'none'");
      }
      if (!(directives.get('frame-ancestors') || []).includes("'none'")) {
        fail('vercel.json', "CSP frame-ancestors deve essere 'none'");
      }
      if (!(directives.get('connect-src') || []).includes('wss://aunnoivzjeiyiczsxzbp.supabase.co')) {
        fail('vercel.json', 'CSP connect-src privo di wss://aunnoivzjeiyiczsxzbp.supabase.co');
      }
    }
    const apiRule = headerRules.find(r => r.source === '/api/(.*)');
    const apiHdrMap = new Map(((apiRule && apiRule.headers) || []).map(h => [String(h.key || '').toLowerCase(), String(h.value || '')]));
    if (!apiHdrMap.get('cache-control')?.includes('no-store') || !apiHdrMap.get('x-robots-tag')?.includes('noindex')) {
      fail('vercel.json', 'Mancano header Cache-Control: no-store o X-Robots-Tag: noindex su /api/(.*)');
    }
    const hasVercelNoindex = headerRules.some(rule =>
      (rule.has || []).some(cond => cond.type === 'host' && String(cond.value || '').includes('vercel\\.app')) &&
      (rule.headers || []).some(h => String(h.key || '').toLowerCase() === 'x-robots-tag' && String(h.value || '').includes('noindex'))
    );
    if (!hasVercelNoindex) fail('vercel.json', 'Manca regola X-Robots-Tag: noindex, nofollow sui domini .vercel.app');
  } catch (e) {
    fail('vercel.json', `JSON non valido: ${e.message}`);
  }
}

// 5. Verifica SEO (robots.txt, sitemap.xml, llms.txt, dove-clicco.js)
checksRun++;
const robotsTxt = readTextSafe(path.join(ROOT, 'robots.txt'), 'robots.txt') || '';
if (robotsTxt && !robotsTxt.includes('Sitemap: https://toscancostruzioni.it/sitemap.xml')) {
  fail('robots.txt', 'Direttiva Sitemap mancante');
}
const sitemapXml = readTextSafe(path.join(ROOT, 'sitemap.xml'), 'sitemap.xml') || '';
const locs = [...sitemapXml.matchAll(/<loc>(https:\/\/toscancostruzioni\.it\/([^<]*))<\/loc>/g)];
if (sitemapXml && locs.length === 0) fail('sitemap.xml', 'Nessun <loc> trovato in sitemap.xml');
if (vercelParsed) {
  for (const [, , rel] of locs) {
    const clean = rel.trim();
    if (!clean) continue;
    const existsDirect = fs.existsSync(path.join(ROOT, clean));
    const existsRewrite = rewriteSet.has(clean) || fs.existsSync(path.join(ROOT, clean + '.html'));
    if (!existsDirect && !existsRewrite) {
      fail('sitemap.xml', `URL in sitemap non corrisponde a un file/rewrite valido: /${clean}`);
    }
  }
}

for (const llmsFile of ['llms.txt', 'llms-full.txt']) {
  checksRun++;
  const llmsPath = path.join(ROOT, llmsFile);
  if (!fs.existsSync(llmsPath)) {
    fail(llmsFile, `File ${llmsFile} mancante`);
  } else {
    const llmsContent = readTextSafe(llmsPath, llmsFile) || '';
    if (/250\s*€\/giorno|60\s*°\s*C|IT06TOSCAN2005FI|Itassitance/i.test(llmsContent)) {
      fail(llmsFile, `Trovati valori obsoleti o refusi in ${llmsFile}`);
    }
    if (/da confermare/i.test(llmsContent)) fail(llmsFile, `Trovato segnaposto "da confermare" in ${llmsFile}`);
    if (!llmsContent.includes('/guida') || !llmsContent.includes('07480210488')) {
      fail(llmsFile, `Mancano riferimenti verificati (/guida o P.IVA 07480210488) in ${llmsFile}`);
    }
  }
}

const doveCliccoPath = path.join(ROOT, 'dove-clicco.js');
checksRun++;
if (!fs.existsSync(doveCliccoPath)) {
  fail('dove-clicco.js', 'File dove-clicco.js mancante');
} else {
  const dcRaw = readTextSafe(doveCliccoPath, 'dove-clicco.js') || '';
  if (HTML_RULES.hundredVwRe.test(dcRaw)) fail('dove-clicco.js', 'Uso vietato di 100vw in dove-clicco.js');
  if (/da confermare/i.test(dcRaw)) fail('dove-clicco.js', 'Trovato segnaposto "da confermare" in dove-clicco.js');
}

// 6. Red Team Static Secret Scan + scansione ricorsiva api/lib/database/config/data/scripts
const secretScanExts = new Set(['.html', '.js', '.mjs', '.json', '.css', '.txt', '.xml']);
const extraSecretPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bsbp_[a-f0-9]{20,}\b/i,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\beyJhbGciOi[A-Za-z0-9._-]{20,}\b/,
  /\bwhsec_[A-Za-z0-9_]{16,}\b/,
  /\brk_live_[A-Za-z0-9_]{16,}\b/,
  /\bpostgres(?:ql)?:\/\/[^:\s"']+:[^@\s"']+@/i,
  /\bSB_KEY\b/,
  /service_role/i
];

function scanSecrets(relLabel, txt) {
  checksRun++;
  for (const err of auditCodeSecrets(relLabel, txt)) {
    errors.push(err);
  }
  for (const pat of extraSecretPatterns) {
    if (pat.test(txt)) {
      fail('SECRET-SCAN', `Possibile segreto/chiave sensibile rilevata in ${relLabel} (${pat})`);
    }
  }
}

for (const f of fs.readdirSync(ROOT)) {
  const full = path.join(ROOT, f);
  if (!fs.statSync(full).isFile()) continue;
  if (!secretScanExts.has(path.extname(f).toLowerCase())) continue;
  const txt = readTextSafe(full, f);
  if (txt !== null) scanSecrets(f, txt);
}

const apiDir = path.join(ROOT, 'api');
checksRun++;
if (fs.existsSync(path.join(apiDir, 'capital-raising-lead.js'))) {
  fail('Regola-0', 'Endpoint proibito api/capital-raising-lead.js ancora presente');
}

function walkScanDir(dirAbs, relPrefix) {
  if (!fs.existsSync(dirAbs)) return;
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const abs = path.join(dirAbs, entry.name);
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      walkScanDir(abs, rel);
    } else if (secretScanExts.has(path.extname(entry.name).toLowerCase())) {
      const txt = readTextSafe(abs, rel);
      if (txt === null) continue;
      if (rel !== 'scripts/brand-check.js') {
        scanSecrets(rel, txt);
      }
      if ((relPrefix === 'api' || relPrefix === 'lib') && entry.name.endsWith('.js')) {
        const emojis = findEmojiMatches(txt);
        if (emojis.length) fail(rel, `Trovate emoji Unicode in ${rel}`);
        if (LEGACY_BRAND_REF_RE.test(txt) || LEGACY_HOLDING_DIR_RE.test(txt)) {
          fail(rel, `Riferimento legacy trovato in ${rel}`);
        }
      }
    }
  }
}

for (const dirName of ['api', 'lib', 'database', 'config', 'data']) {
  walkScanDir(path.join(ROOT, dirName), dirName);
}
for (const scriptFile of ['scripts/check-mobile.js', 'scripts/hash-pri-password.mjs']) {
  const abs = path.join(ROOT, scriptFile);
  if (fs.existsSync(abs)) {
    const txt = readTextSafe(abs, scriptFile);
    if (txt !== null) scanSecrets(scriptFile, txt);
  }
}

// 7. Verifica Regola 0 CEO + /guida
for (const rf of ['capital-raising.html', 'crowdfunding-immobiliare-chiuso-unico-investitore-toscana.html']) {
  checksRun++;
  if (fs.existsSync(path.join(ROOT, rf))) fail('Regola-0', `Pagina proibita ancora presente su disco: ${rf}`);
}
for (const rwForbidden of ['capital-raising', 'crowdfunding-immobiliare-chiuso-unico-investitore-toscana']) {
  checksRun++;
  if (rewriteSet.has(rwForbidden)) fail('vercel.json', `Rewrite proibito Regola 0 ancora presente: /${rwForbidden}`);
}

const regola0UrlPattern = /\/capital-raising\b|\/data-room(?:\.html)?\b|\/foglio-lavori(?:\.html)?\b|crowdfunding-immobiliare-chiuso/i;
const regola0TextPattern = /\bcapital raising\b|crowdfunding chiuso|approved members area/i;
const noindexPublicLinkPattern = /(?:href=["']|['"])\/(?:stato-cantiere|kit-commerciale|styleguide)\b/i;

checksRun++;
if (regola0UrlPattern.test(sitemapXml)) fail('sitemap.xml', 'sitemap.xml contiene ancora una delle 4 URL Regola 0');
for (const docFile of ['llms.txt', 'llms-full.txt', 'dove-clicco.js']) {
  checksRun++;
  const docContent = readTextSafe(path.join(ROOT, docFile), docFile) || '';
  if (regola0UrlPattern.test(docContent) || regola0TextPattern.test(docContent)) {
    fail(docFile, `${docFile} contiene ancora riferimenti Regola 0`);
  }
}

for (const noindexFile of ['data-room.html', 'foglio-lavori.html', 'accedi.html']) {
  const noindexPath = path.join(ROOT, noindexFile);
  checksRun++;
  if (noindexFile === 'accedi.html' && !fs.existsSync(noindexPath)) {
    fail(noindexFile, 'Pagina login noindex accedi.html mancante');
  }
  if (fs.existsSync(noindexPath)) {
    const raw = readTextSafe(noindexPath, noindexFile) || '';
    if (!/<meta\s+name=["']robots["']\s+content=["']noindex,\s*nofollow["']/i.test(raw)) {
      fail(noindexFile, `${noindexFile} deve avere meta robots noindex, nofollow`);
    }
    const baseName = noindexFile.replace(/\.html$/, '');
    if (robotsTxt && !robotsTxt.includes(`Disallow: /${baseName}`)) {
      fail('robots.txt', `Manca Disallow: /${baseName} in robots.txt`);
    }
    if (vercelParsed) {
      const headerRules = Array.isArray(vercelParsed.headers) ? vercelParsed.headers : [];
      const hasHeaderNoindex = headerRules.some(rule =>
        String(rule.source || '').includes(baseName) &&
        (rule.headers || []).some(h => String(h.key || '').toLowerCase() === 'x-robots-tag' && String(h.value || '').includes('noindex'))
      );
      if (!hasHeaderNoindex) fail('vercel.json', `Manca regola headers X-Robots-Tag noindex per ${baseName}`);
      if (noindexFile === 'accedi.html') {
        if (!rewriteSet.has('accedi')) fail('vercel.json', 'Manca rewrite /accedi -> /accedi.html');
        if (/\/accedi\b/i.test(sitemapXml)) fail('sitemap.xml', 'sitemap.xml non deve mai contenere /accedi');
      }
    }
  }
}

checksRun++;
if (!fs.existsSync(path.join(ROOT, 'guida.html'))) fail('guida', 'File guida.html mancante');
if (vercelParsed && !rewriteSet.has('guida')) fail('vercel.json', 'Manca rewrite /guida -> /guida.html');
if (sitemapXml && !sitemapXml.includes('https://toscancostruzioni.it/guida')) {
  fail('sitemap.xml', 'Manca URL https://toscancostruzioni.it/guida in sitemap.xml');
}

const internalOnlyHtml = new Set(['kit-commerciale.html', 'stato-cantiere.html', 'styleguide.html', 'data-room.html', 'foglio-lavori.html', 'accedi.html']);
const accediAnchorRe = /<a\b[^>]*href=["']\/accedi(?:\?[^"']*)?["'][^>]*>([\s\S]*?)<\/a>/gi;
const accediForbiddenLabelRe = /\b(?:investitor[ie]?|capital\s+raising|crowdfunding|quot[ea]|ticket|raccolta)\b/i;
for (const file of htmlFiles) {
  if (internalOnlyHtml.has(file)) continue;
  checksRun++;
  const raw = readTextSafe(path.join(ROOT, file), file);
  if (raw === null) continue;
  if (regola0UrlPattern.test(raw) || regola0TextPattern.test(raw)) {
    fail(file, 'Link o riferimento Regola 0 presente in pagina pubblica');
  }
  if (noindexPublicLinkPattern.test(raw)) {
    fail(file, 'Link pubblico verso rotta interna noindex (/stato-cantiere, /kit-commerciale o /styleguide)');
  }
  for (const m of raw.matchAll(accediAnchorRe)) {
    const fullTag = m[0];
    const innerTxt = (m[1] || '').replace(/<[^>]+>/g, ' ').trim();
    if (!/\brel=["'][^"']*\bnofollow\b[^"']*["']/i.test(fullTag)) {
      fail(file, 'Il link a /accedi deve avere obbligatoriamente rel="nofollow"');
    }
    if (accediForbiddenLabelRe.test(innerTxt)) {
      fail(file, `Etichetta /accedi non conforme alla Regola 0 CEO: "${innerTxt}"`);
    }
  }
  if (!/href=["']\/guida(?:\?lang=en)?["']/i.test(raw)) {
    fail(file, 'Manca link /guida nel menu pubblico desktop/mobile');
  }
  if (!/src=["']\/dove-clicco\.js["']/i.test(raw)) {
    fail(file, 'Manca script /dove-clicco.js nella pagina pubblica');
  }
}

console.log('=== brand:check Toscan Costruzioni (shared/tooling wrapper) ===');
console.log(`Controlli statici eseguiti: ${checksRun}`);
if (errors.length > 0) {
  console.error(`\nFALLITO CON ${errors.length} ERRORI:`);
  for (const err of errors) console.error(' -', err);
  process.exit(1);
}
console.log('ESITO: 0 ERRORI (100% PASS)');
process.exit(0);
