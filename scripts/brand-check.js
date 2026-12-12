#!/usr/bin/env node
/**
 * TOSCAN COSTRUZIONI · BLUEARROYO S.R.L.
 * brand:check — Verifica integrita brand, Regola Zero, Flow 2026, Security, SEO e Red Team Static Audit
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = [];
let checksRun = 0;

function pass(label) {
  checksRun++;
  return label;
}

function fail(scope, msg) {
  errors.push(`[${scope}] ${msg}`);
}

const htmlFiles = fs.readdirSync(ROOT).filter(f => f.endsWith('.html')).sort();
const toscanHtmlFiles = htmlFiles;
const cssFiles = fs.readdirSync(ROOT).filter(f => f.endsWith('.css')).sort();

// 1. Verifica HTML Toscan (Brand, Regola Zero, Flow 2026, Sicurezza DOM, Assets)
for (const file of toscanHtmlFiles) {
  const full = path.join(ROOT, file);
  const raw = fs.readFileSync(full, 'utf8');
  checksRun++;

  // Title & Viewport
  if (!/<title>[^<]+<\/title>/i.test(raw)) fail(file, 'Tag <title> mancante o vuoto');
  const vpMatch = raw.match(/<meta\s+name=["']viewport["']\s+content=["']([^"']+)["']/i);
  if (!vpMatch || !vpMatch[1].includes('viewport-fit=cover')) {
    fail(file, 'Meta viewport privo di viewport-fit=cover');
  }
  if (vpMatch && (/user-scalable\s*=\s*no/i.test(vpMatch[1]) || /maximum-scale\s*=\s*1(\.0)?\b/i.test(vpMatch[1]))) {
    fail(file, 'Zoom bloccato nel meta viewport');
  }

  // Regola Zero: zero placeholder [DA CONFERMARE] o da confermare
  if (/da confermare/i.test(raw)) {
    fail(file, 'Trovato segnaposto "da confermare" non risolto');
  }

  // Flow 2026: zero emoji Unicode
  const emojiMatches = raw.match(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu);
  if (emojiMatches) {
    fail(file, `Trovate emoji Unicode vietate (${emojiMatches.slice(0, 5).join(' ')})`);
  }

  // Flow 2026: zero raw <select>
  if (/<select[\s>]/i.test(raw)) {
    fail(file, 'Trovato elemento <select> grezzo vietato da Flow 2026');
  }

  // Sicurezza DOM: zero innerHTML / eval / document.write / new Function
  if (/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write\s*\(|\beval\s*\(|new\s+Function\s*\(/i.test(raw)) {
    fail(file, 'Trovato sink DOM non sicuro (innerHTML/eval/document.write)');
  }

  // Brand Palette: zero blu Tailwind / elettrico hardcoded e zero 100vw / overflow-x hidden su html/body
  if (/bg-blue-|text-blue-|#2563eb|#3b82f6|#1d4ed8/i.test(raw)) {
    fail(file, 'Trovato colore blu elettrico fuori palette');
  }
  const styleBlocks = raw.match(/<style[\s\S]*?<\/style>/gi) || [];
  for (const sb of styleBlocks) {
    if (/\b100vw\b/.test(sb)) fail(file, 'Uso vietato di 100vw nei blocchi CSS');
    if (/(?:html|body)[^{]*\{[^}]*overflow(?:-x)?\s*:\s*(?:hidden|clip)/i.test(sb)) {
      fail(file, 'Uso vietato di overflow/overflow-x hidden|clip su html o body');
    }
  }

  // Coerenza regole aziendali verificate: penale 150 €/gg (mai 250), biancheria 90°C (mai 60°C), P.IVA reale
  if (/60\s*°\s*C/i.test(raw)) {
    fail(file, 'Trovata temperatura sanificazione obsoleta 60°C (ufficiale: 90°C)');
  }
  if (/(?:penal[ei]|ritard|delay)[^.\n<]{0,60}(?:250\s*€|€\s*250)|250\s*€\/g|€\s*250\/day/i.test(raw)) {
    fail(file, 'Trovata penale obsoleta 250 € (ufficiale Task #34: 150 €/giorno max 5%)');
  }
  if (/IT06TOSCAN2005FI/i.test(raw)) {
    fail(file, 'Trovata P.IVA storica non valida IT06TOSCAN2005FI');
  }

  // Controllo immagini statiche referenziate (src="assets/..." / href="assets/...")
  const assetRefs = [...raw.matchAll(/(?:src|href)=["']\/?(assets\/[^"'?#]+)["']/gi)].map(m => m[1]);
  for (const rel of assetRefs) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs) || fs.statSync(abs).size === 0) {
      fail(file, `Asset mancante o vuoto su disco: ${rel}`);
    }
  }
}

// Verifica immagini dinamiche referenziate nel JS di index.html
const indexRaw = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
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

// 2. Verifica assenza crm.html pubblico (deve redirigere verso https://smartsbookings.com/admin/crm)
const crmPath = path.join(ROOT, 'crm.html');
checksRun++;
if (fs.existsSync(crmPath)) {
  fail('crm.html', 'crm.html deve essere rimosso dal deploy pubblico (redirect obbligatorio verso https://smartsbookings.com/admin/crm)');
}

// Verifica assenza localhost:3000 e indirizzi operativi vietati su tutti gli HTML Toscan
for (const file of toscanHtmlFiles) {
  const raw = fs.readFileSync(path.join(ROOT, file), 'utf8');
  checksRun++;
  if (/localhost:3000/i.test(raw)) {
    fail(file, 'Trovato endpoint locale obsoleto localhost:3000 (ufficiale Holding: 3001)');
  }
  if (/Via dell['’]?Agnolo|Corridoni/i.test(raw)) {
    fail(file, 'Trovato indirizzo operativo interno vietato su sito web (Via dell\'Agnolo / Corridoni)');
  }
}

// 3. Verifica CSS e JS statici
for (const css of cssFiles) {
  checksRun++;
  const raw = fs.readFileSync(path.join(ROOT, css), 'utf8');
  if (/\b100vw\b/.test(raw)) fail(css, 'Uso vietato di 100vw');
  if (/(?:html|body)[^{]*\{[^}]*overflow(?:-x)?\s*:\s*(?:hidden|clip)/i.test(raw)) {
    fail(css, 'Uso vietato di overflow/overflow-x hidden|clip su html o body');
  }
  if (/bg-blue-|#2563eb|#3b82f6/i.test(raw)) fail(css, 'Colore fuori palette trovato');
}

const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
checksRun++;
if (/\.innerHTML\b|\.outerHTML\b|\beval\s*\(/.test(appJs)) fail('app.js', 'Uso non sicuro di innerHTML/eval');
if (/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu.test(appJs)) fail('app.js', 'Trovate emoji Unicode in app.js');

const dbJsonRaw = fs.readFileSync(path.join(ROOT, 'database/db.json'), 'utf8');
checksRun++;
try {
  const dbObj = JSON.parse(dbJsonRaw);
  if (dbObj.azienda?.partita_iva !== '07480210488') fail('database/db.json', 'P.IVA non allineata a 07480210488');
  if (!Array.isArray(dbObj.progetti) || dbObj.progetti.length !== 0 || !Array.isArray(dbObj.lead) || dbObj.lead.length !== 0) {
    fail('database/db.json', 'database/db.json deve essere privo di dati fittizi (progetti/lead vuoti)');
  }
} catch (e) {
  fail('database/db.json', `JSON non valido: ${e.message}`);
}

// 4. Verifica vercel.json (Security Headers, Rewrites, Noindex preview)
const vercelPath = path.join(ROOT, 'vercel.json');
checksRun++;
try {
  const vc = JSON.parse(fs.readFileSync(vercelPath, 'utf8'));
  if (vc.routes) fail('vercel.json', 'Usa "rewrites" + "headers" senza "routes" legacy');
  const rewrites = vc.rewrites || [];
  for (const rw of rewrites) {
    const dest = (rw.destination || '').replace(/^\//, '');
    if (!fs.existsSync(path.join(ROOT, dest))) {
      fail('vercel.json', `Rewrite ${rw.source} punta a file inesistente: ${dest}`);
    }
  }
  const redirects = vc.redirects || [];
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
  const allHeaders = (vc.headers || []).flatMap(h => h.headers || []).map(x => x.key.toLowerCase());
  for (const reqHdr of ['content-security-policy', 'x-frame-options', 'x-content-type-options', 'referrer-policy', 'permissions-policy']) {
    if (!allHeaders.includes(reqHdr)) fail('vercel.json', `Header di sicurezza mancante: ${reqHdr}`);
  }
  const cspHeader = (vc.headers || []).flatMap(h => h.headers || []).find(x => x.key.toLowerCase() === 'content-security-policy');
  if (cspHeader && /http:\/\/localhost/i.test(cspHeader.value || '')) {
    fail('vercel.json', 'CSP di produzione non deve contenere endpoint http://localhost');
  }
  const hasVercelNoindex = (vc.headers || []).some(rule =>
    (rule.has || []).some(cond => cond.type === 'host' && String(cond.value || '').includes('vercel\\.app')) &&
    (rule.headers || []).some(h => h.key.toLowerCase() === 'x-robots-tag' && h.value.includes('noindex'))
  );
  if (!hasVercelNoindex) fail('vercel.json', 'Manca regola X-Robots-Tag: noindex, nofollow sui domini .vercel.app');
} catch (e) {
  fail('vercel.json', `JSON non valido: ${e.message}`);
}

// 5. Verifica SEO (robots.txt, sitemap.xml, llms.txt)
checksRun++;
const robotsTxt = fs.readFileSync(path.join(ROOT, 'robots.txt'), 'utf8');
if (!robotsTxt.includes('Sitemap: https://toscancostruzioni.it/sitemap.xml')) {
  fail('robots.txt', 'Direttiva Sitemap mancante');
}
const sitemapXml = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
const locs = [...sitemapXml.matchAll(/<loc>(https:\/\/toscancostruzioni\.it\/([^<]*))<\/loc>/g)];
if (locs.length === 0) fail('sitemap.xml', 'Nessun <loc> trovato in sitemap.xml');
const vcRewrites = JSON.parse(fs.readFileSync(vercelPath, 'utf8')).rewrites || [];
const rewriteSet = new Set(vcRewrites.map(r => r.source.replace(/^\//, '')));
for (const [, , rel] of locs) {
  const clean = rel.trim();
  if (!clean) continue;
  const existsDirect = fs.existsSync(path.join(ROOT, clean));
  const existsRewrite = rewriteSet.has(clean) || fs.existsSync(path.join(ROOT, clean + '.html'));
  if (!existsDirect && !existsRewrite) {
    fail('sitemap.xml', `URL in sitemap non corrisponde a un file/rewrite valido: /${clean}`);
  }
}

for (const llmsFile of ['llms.txt', 'llms-full.txt']) {
  const llmsPath = path.join(ROOT, llmsFile);
  checksRun++;
  if (!fs.existsSync(llmsPath)) {
    fail(llmsFile, `File ${llmsFile} mancante`);
  } else {
    const llmsContent = fs.readFileSync(llmsPath, 'utf8');
    if (/250\s*€\/giorno|60\s*°\s*C|IT06TOSCAN2005FI|Itassitance/i.test(llmsContent)) {
      fail(llmsFile, `Trovati valori obsoleti o refusi in ${llmsFile}`);
    }
    if (/da confermare/i.test(llmsContent)) {
      fail(llmsFile, `Trovato segnaposto "da confermare" in ${llmsFile}`);
    }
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
  const dcRaw = fs.readFileSync(doveCliccoPath, 'utf8');
  if (/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write\s*\(|\beval\s*\(|new\s+Function\s*\(/.test(dcRaw)) {
    fail('dove-clicco.js', 'Uso non sicuro di innerHTML/eval');
  }
  if (/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu.test(dcRaw)) {
    fail('dove-clicco.js', 'Trovate emoji Unicode in dove-clicco.js');
  }
  if (/\b100vw\b/.test(dcRaw)) {
    fail('dove-clicco.js', 'Uso vietato di 100vw in dove-clicco.js');
  }
  if (/da confermare/i.test(dcRaw)) {
    fail('dove-clicco.js', 'Trovato segnaposto "da confermare" in dove-clicco.js');
  }
}

// 6. Red Team Static Secret Scan (su tutti i file serviti inclusi api/*.js)
const secretScanExts = new Set(['.html', '.js', '.json', '.css', '.txt', '.xml']);
const secretPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bsbp_[a-f0-9]{20,}\b/i,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\beyJhbGciOi[A-Za-z0-9._-]{20,}\b/,
  /\bSB_KEY\b/,
  /service_role/i
];
for (const f of fs.readdirSync(ROOT)) {
  const full = path.join(ROOT, f);
  if (!fs.statSync(full).isFile()) continue;
  if (!secretScanExts.has(path.extname(f).toLowerCase())) continue;
  checksRun++;
  const txt = fs.readFileSync(full, 'utf8');
  for (const pat of secretPatterns) {
    if (pat.test(txt)) {
      fail('SECRET-SCAN', `Possibile segreto/chiave sensibile rilevata in ${f} (${pat})`);
    }
  }
}

const apiDir = path.join(ROOT, 'api');
checksRun++;
if (fs.existsSync(path.join(apiDir, 'capital-raising-lead.js'))) {
  fail('Regola-0', 'Endpoint proibito api/capital-raising-lead.js ancora presente');
}
const dirSecretTargets = [
  { label: 'api', dir: apiDir },
  { label: 'lib', dir: path.join(ROOT, 'lib') }
];
for (const target of dirSecretTargets) {
  if (!fs.existsSync(target.dir)) continue;
  for (const f of fs.readdirSync(target.dir).filter(x => x.endsWith('.js'))) {
    checksRun++;
    const txt = fs.readFileSync(path.join(target.dir, f), 'utf8');
    for (const pat of secretPatterns) {
      if (pat.test(txt)) {
        fail('SECRET-SCAN', `Possibile segreto/chiave sensibile rilevata in ${target.label}/${f} (${pat})`);
      }
    }
  }
}

// 7. Verifica Regola 0 CEO (assenza offerte investimento / 4 URL rimosse-deindicizzate) + presenza /guida
const regola0ForbiddenFiles = [
  'capital-raising.html',
  'crowdfunding-immobiliare-chiuso-unico-investitore-toscana.html'
];
for (const rf of regola0ForbiddenFiles) {
  checksRun++;
  if (fs.existsSync(path.join(ROOT, rf))) {
    fail('Regola-0', `Pagina proibita ancora presente su disco: ${rf}`);
  }
}
for (const rwForbidden of ['capital-raising', 'crowdfunding-immobiliare-chiuso-unico-investitore-toscana']) {
  checksRun++;
  if (rewriteSet.has(rwForbidden)) {
    fail('vercel.json', `Rewrite proibito Regola 0 ancora presente: /${rwForbidden}`);
  }
}
const regola0UrlPattern = /\/capital-raising\b|\/data-room(?:\.html)?\b|\/foglio-lavori(?:\.html)?\b|crowdfunding-immobiliare-chiuso/i;
const regola0TextPattern = /\bcapital raising\b|crowdfunding chiuso|approved members area/i;
const noindexPublicLinkPattern = /(?:href=["']|['"])\/(?:stato-cantiere|kit-commerciale|styleguide)\b/i;
checksRun++;
if (regola0UrlPattern.test(sitemapXml)) {
  fail('sitemap.xml', 'sitemap.xml contiene ancora una delle 4 URL Regola 0');
}
for (const docFile of ['llms.txt', 'llms-full.txt', 'dove-clicco.js']) {
  checksRun++;
  const docContent = fs.readFileSync(path.join(ROOT, docFile), 'utf8');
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
    const raw = fs.readFileSync(noindexPath, 'utf8');
    if (!/<meta\s+name=["']robots["']\s+content=["']noindex,\s*nofollow["']/i.test(raw)) {
      fail(noindexFile, `${noindexFile} deve avere meta robots noindex, nofollow`);
    }
    const baseName = noindexFile.replace(/\.html$/, '');
    if (!robotsTxt.includes(`Disallow: /${baseName}`)) {
      fail('robots.txt', `Manca Disallow: /${baseName} in robots.txt`);
    }
    const vcText = fs.readFileSync(vercelPath, 'utf8');
    if (!vcText.includes(baseName)) {
      fail('vercel.json', `Manca regola X-Robots-Tag noindex per ${baseName}`);
    }
    if (noindexFile === 'accedi.html') {
      if (!rewriteSet.has('accedi')) {
        fail('vercel.json', 'Manca rewrite /accedi -> /accedi.html');
      }
      if (/\/accedi\b/i.test(sitemapXml)) {
        fail('sitemap.xml', 'sitemap.xml non deve mai contenere /accedi');
      }
    }
  }
}
checksRun++;
if (!fs.existsSync(path.join(ROOT, 'guida.html'))) {
  fail('guida', 'File guida.html mancante');
}
if (!rewriteSet.has('guida')) {
  fail('vercel.json', 'Manca rewrite /guida -> /guida.html');
}
if (!sitemapXml.includes('https://toscancostruzioni.it/guida')) {
  fail('sitemap.xml', 'Manca URL https://toscancostruzioni.it/guida in sitemap.xml');
}
const internalOnlyHtml = new Set(['kit-commerciale.html', 'stato-cantiere.html', 'styleguide.html', 'data-room.html', 'foglio-lavori.html', 'accedi.html']);
const accediAnchorRe = /<a\b[^>]*href=["']\/accedi(?:\?[^"']*)?["'][^>]*>([\s\S]*?)<\/a>/gi;
const accediForbiddenLabelRe = /\b(?:investitor[ie]?|capital\s+raising|crowdfunding|quot[ea]|ticket|raccolta)\b/i;
for (const file of toscanHtmlFiles) {
  if (internalOnlyHtml.has(file)) continue;
  checksRun++;
  const raw = fs.readFileSync(path.join(ROOT, file), 'utf8');
  if (regola0UrlPattern.test(raw) || regola0TextPattern.test(raw)) {
    fail(file, 'Link o riferimento Regola 0 presente in pagina pubblica');
  }
  if (noindexPublicLinkPattern.test(raw)) {
    fail(file, 'Link pubblico verso rotta interna noindex (/stato-cantiere, /kit-commerciale o /styleguide)');
  }
  const accediMatches = [...raw.matchAll(accediAnchorRe)];
  for (const m of accediMatches) {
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

console.log(`=== brand:check Toscan Costruzioni ===`);
console.log(`Controlli statici eseguiti: ${checksRun}`);
if (errors.length > 0) {
  console.error(`\nFALLITO CON ${errors.length} ERRORI:`);
  for (const err of errors) console.error(' -', err);
  process.exit(1);
}
console.log('ESITO: 0 ERRORI (100% PASS)');
process.exit(0);
