#!/usr/bin/env node
/**
 * REGOLA BASE PERMANENTE — IL DESIGN NON SI TAGLIA MAI
 * Comando: npm run check:mobile
 *
 * Dimensioni obbligatorie:
 * - 320 x 568, 360 x 800, 390 x 844, 430 x 932, 768 x 1024, 844 x 390
 * - + Desktop 1280 x 800 + test interattivi (EN/IT, menu, modali, stima, form, XSS)
 *
 * Motori obbligatori:
 * - Chromium con profilo telefono Android (Pixel 7)
 * - WebKit con profilo iPhone (iPhone 14)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium, webkit, devices } = require('playwright');

const ROOT_DIR = path.resolve(__dirname, '..');
const HOLDING_SHARED_V1_PREFIX = 'https://palazzina-holding-blue-arroyo.vercel.app/shared/v1/';
const HOLDING_SHARED_V1_DIR = process.env.HOLDING_SHARED_V1_DIR
  ? path.resolve(process.env.HOLDING_SHARED_V1_DIR)
  : path.resolve(ROOT_DIR, '..', 'HOLDING ', 'shared', 'v1');
const SHARED_MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
};

async function attachOfflineExternalRoute(context, { abortShared = false } = {}) {
  await context.route('https://**', async route => {
    try {
      const url = route.request().url();
      if (!abortShared && url.startsWith(HOLDING_SHARED_V1_PREFIX) && fs.existsSync(HOLDING_SHARED_V1_DIR)) {
        const rel = url.slice(HOLDING_SHARED_V1_PREFIX.length).split('?')[0].replace(/^\/+/, '');
        const baseReal = fs.realpathSync(HOLDING_SHARED_V1_DIR);
        const abs = path.resolve(baseReal, rel);
        if (abs.startsWith(baseReal + path.sep) && fs.existsSync(abs)) {
          const realAbs = fs.realpathSync(abs);
          if (realAbs.startsWith(baseReal + path.sep) && fs.statSync(realAbs).isFile()) {
            const ext = path.extname(realAbs).toLowerCase();
            return await route.fulfill({
              status: 200,
              contentType: SHARED_MIME_TYPES[ext] || 'application/octet-stream',
              body: fs.readFileSync(realAbs)
            });
          }
        }
      }
    } catch (err) {
      console.warn(`[check:mobile] Errore route offline shared/v1: ${err.message}`);
    }
    return route.abort();
  });
}

const VIEWPORTS = [
  { width: 320, height: 568, label: '320x568' },
  { width: 360, height: 800, label: '360x800' },
  { width: 390, height: 844, label: '390x844' },
  { width: 430, height: 932, label: '430x932' },
  { width: 768, height: 1024, label: '768x1024' },
  { width: 844, height: 390, label: '844x390' }
];

const DESKTOP_ROUTES = [
  '/index.html',
  '/guida.html',
  '/data-room.html',
  '/preventivo-tipo.html',
  '/foglio-lavori.html',
  '/kit-commerciale.html',
  '/stato-cantiere.html',
  '/accedi.html',
  '/blog.html',
  '/partner-architetti-agenzie-property-manager-toscana.html',
  '/tuscany-renovation-contractor.html'
];

// Tutte le pagine pubbliche e interne (IT + EN) + i 5 ruoli interni + i livelli della Cipolla
const ROUTES_ALL = [
  { url: '/index.html', name: 'index-it', fullMatrix: true, hasMenu: true },
  { url: '/guida.html', name: 'guida', fullMatrix: true, hasMenu: true },
  { url: '/tuscany-renovation-contractor.html', name: 'index-en', fullMatrix: true, hasMenu: true },
  { url: '/tuscany-hospitality-investment-general-contractor.html', name: 'hospitality-en', fullMatrix: true, hasMenu: true },
  { url: '/blog.html', name: 'blog-it', fullMatrix: true, hasMenu: true },
  { url: '/preventivo-tipo.html', name: 'preventivo-tipo', fullMatrix: true, hasMenu: true },
  { url: '/data-room.html', name: 'data-room', fullMatrix: true, hasMenu: true },
  { url: '/foglio-lavori.html', name: 'foglio-lavori', fullMatrix: true, hasModal: true, hasMenu: true },
  { url: '/partner-architetti-agenzie-property-manager-toscana.html', name: 'partner-b2b', fullMatrix: true, hasMenu: true },
  { url: '/styleguide.html', name: 'styleguide', fullMatrix: true },
  { url: '/kit-commerciale.html?role=dir', name: 'kit-role-dir', fullMatrix: true },
  { url: '/kit-commerciale.html?role=sales', name: 'kit-role-sales', fullMatrix: true },
  { url: '/kit-commerciale.html?role=tech', name: 'kit-role-tech', fullMatrix: true },
  { url: '/kit-commerciale.html?role=admin', name: 'kit-role-admin', fullMatrix: true },
  { url: '/kit-commerciale.html?role=hosp', name: 'kit-role-hosp', fullMatrix: true },
  { url: '/stato-cantiere.html', name: 'cantiere-L1', fullMatrix: true, hasCipolla: true },
  { url: '/accedi.html', name: 'accedi', fullMatrix: true },
  { url: '/affitti-brevi-toscana.html', name: 'seo-affitti-brevi', fullMatrix: true, hasMenu: true },
  { url: '/agriturismo-resort-arezzo-maremma-grosseto.html', name: 'seo-arezzo-maremma', fullMatrix: true, hasMenu: true },
  { url: '/agriturismo-wine-resort-siena-val-dorcia.html', name: 'seo-siena-valdorcia', fullMatrix: true, hasMenu: true },
  { url: '/arredo-contract-ffe-domotica-hotel-short-term-toscana.html', name: 'seo-arredo-ffe', fullMatrix: true, hasMenu: true },
  { url: '/bonus-ristrutturazione-2026.html', name: 'seo-bonus-2026', fullMatrix: true, hasMenu: true },
  { url: '/cambio-destinazione-uso-hotel-short-term-toscana.html', name: 'seo-cambio-uso', fullMatrix: true, hasMenu: true },
  { url: '/costruzione-hotel-student-housing-toscana.html', name: 'seo-costruzione-hotel', fullMatrix: true, hasMenu: true },
  { url: '/general-contractor-firenze.html', name: 'seo-gc-firenze', fullMatrix: true, hasMenu: true },
  { url: '/hotel-ville-short-term-lucca-versilia.html', name: 'seo-lucca-versilia', fullMatrix: true, hasMenu: true },
  { url: '/ristrutturazione-casale-toscano.html', name: 'seo-casale-toscano', fullMatrix: true, hasMenu: true },
  { url: '/ristrutturazione-toscana.html', name: 'seo-ristrutturazione-toscana', fullMatrix: true, hasMenu: true },
  { url: '/student-housing-pbsa-firenze-pisa.html', name: 'seo-student-housing', fullMatrix: true, hasMenu: true },
  { url: '/sviluppo-immobili-short-medium-term-firenze.html', name: 'seo-sviluppo-firenze', fullMatrix: true, hasMenu: true }
];

function startStaticServer(rootDir) {
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8'
  };

  let vercelRewrites = new Map();
  try {
    const vc = JSON.parse(fs.readFileSync(path.join(rootDir, 'vercel.json'), 'utf8'));
    for (const rw of vc.rewrites || []) {
      vercelRewrites.set(rw.source, rw.destination);
    }
  } catch (err) {
    throw new Error(`Impossibile leggere vercel.json in startStaticServer: ${err.message}`);
  }

  return new Promise((resolve, reject) => {
    const rootResolved = path.resolve(rootDir);
    const server = http.createServer((req, res) => {
      try {
        let cleanUrl = decodeURIComponent((req.url || '/').split('?')[0]);
        if (cleanUrl.startsWith('/dossier/') && cleanUrl.endsWith('.pdf')) {
          res.writeHead(200, {
            'Content-Type': 'application/pdf',
            'Content-Disposition': 'inline'
          });
          res.end('%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n');
          return;
        }
        if (vercelRewrites.has(cleanUrl)) cleanUrl = vercelRewrites.get(cleanUrl);
        if (cleanUrl.startsWith('https://') || cleanUrl.startsWith('http://')) {
          res.writeHead(404);
          res.end('External rewrite not served locally');
          return;
        }
        let relPath = cleanUrl;
        if (relPath === '/' || relPath.endsWith('/')) relPath += 'index.html';
        const fullPath = path.resolve(rootResolved, relPath.replace(/^\/+/, ''));
        if (!fullPath.startsWith(rootResolved + path.sep)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
          const ext = path.extname(fullPath).toLowerCase();
          res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
          fs.createReadStream(fullPath).pipe(res);
        } else if (fs.existsSync(fullPath + '.html')) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          fs.createReadStream(fullPath + '.html').pipe(res);
        } else {
          res.writeHead(404);
          res.end('Not found');
        }
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
    server.on('error', reject);
  });
}

function runStaticCodeAudit() {
  const htmlFiles = fs.readdirSync(ROOT_DIR).filter(f => f.endsWith('.html'));
  const cssFiles = fs.readdirSync(ROOT_DIR).filter(f => f.endsWith('.css'));
  const violations = [];

  for (const file of htmlFiles) {
    const raw = fs.readFileSync(path.join(ROOT_DIR, file), 'utf8');
    const vpMatch = raw.match(/<meta\s+name=["']viewport["']\s+content=["']([^"']+)["']/i);
    if (!vpMatch) {
      violations.push(`[Static Viewport] ${file}: manca <meta name="viewport">`);
    } else {
      const vp = vpMatch[1];
      if (!vp.includes('viewport-fit=cover')) {
        violations.push(`[Static Viewport] ${file}: manca viewport-fit=cover in "${vp}"`);
      }
      if (/user-scalable\s*=\s*no/i.test(vp) || /maximum-scale\s*=\s*1(\.0)?\b/i.test(vp)) {
        violations.push(`[Static Viewport] ${file}: zoom bloccato (${vp})`);
      }
    }
    const styleBlocks = raw.match(/<style[\s\S]*?<\/style>/gi) || [];
    for (const sb of styleBlocks) {
      if (/\b100vw\b/.test(sb)) {
        violations.push(`[Static CSS 100vw] ${file}: trovato uso vietato di 100vw nel blocco <style>`);
      }
      if (/html\s*,\s*body\s*\{[^}]*overflow(-x)?\s*:\s*(hidden|clip)/i.test(sb) ||
          /body\s*\{[^}]*overflow-x\s*:\s*(hidden|clip)/i.test(sb) ||
          /html\s*\{[^}]*overflow-x\s*:\s*(hidden|clip)/i.test(sb)) {
        violations.push(`[Static CSS overflow-x] ${file}: trovato overflow-x: hidden/clip su html o body`);
      }
    }
  }

  for (const file of cssFiles) {
    const raw = fs.readFileSync(path.join(ROOT_DIR, file), 'utf8');
    if (/\b100vw\b/.test(raw)) {
      violations.push(`[Static CSS 100vw] ${file}: trovato uso vietato di 100vw`);
    }
    if (/html\s*,\s*body\s*\{[^}]*overflow(-x)?\s*:\s*(hidden|clip)/i.test(raw) ||
        /body\s*\{[^}]*overflow-x\s*:\s*(hidden|clip)/i.test(raw) ||
        /html\s*\{[^}]*overflow-x\s*:\s*(hidden|clip)/i.test(raw)) {
      violations.push(`[Static CSS overflow-x] ${file}: trovato overflow-x: hidden/clip su html o body`);
    }
  }

  return violations;
}

async function evaluateViewportState(page, stateLabel) {
  return page.evaluate((sLabel) => {
    const errs = [];
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;

    const htmlStyle = window.getComputedStyle(document.documentElement);
    const bodyStyle = window.getComputedStyle(document.body);
    if (htmlStyle.overflowX === 'hidden' || htmlStyle.overflowX === 'clip') {
      errs.push(`[Regola Vietata] (${sLabel}) html ha overflow-x: ${htmlStyle.overflowX}`);
    }
    if (bodyStyle.overflowX === 'hidden' || bodyStyle.overflowX === 'clip') {
      errs.push(`[Regola Vietata] (${sLabel}) body ha overflow-x: ${bodyStyle.overflowX}`);
    }
    document.documentElement.style.overflowX = 'visible';
    document.body.style.overflowX = 'visible';

    function isVisible(el) {
      if (!el || !(el instanceof Element)) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
      if (el.closest('[hidden], [aria-hidden="true"]:not(.mobile-drawer.is-open):not(.mnav.open)')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0.5 && r.height > 0.5;
    }

    function isInsideIntentionalHorizontalScroller(el) {
      let cur = el.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const st = window.getComputedStyle(cur);
        if (st.overflowX === 'auto' || st.overflowX === 'scroll') {
          return true;
        }
        cur = cur.parentElement;
      }
      return false;
    }

    function describeEl(el) {
      const tag = el.tagName.toLowerCase();
      const id = el.id ? `#${el.id}` : '';
      const cls = el.className && typeof el.className === 'string'
        ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
        : '';
      const txt = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 28);
      return `<${tag}${id}${cls}${txt ? ` "${txt}"` : ''}>`;
    }

    // 1. scrollWidth > clientWidth
    const scrollW = document.documentElement.scrollWidth;
    if (scrollW > vw + 1) {
      errs.push(`[#1 ScrollWidth > ClientWidth] (${sLabel}) scrollWidth=${scrollW}px > clientWidth=${vw}px`);
    }

    // 2. Elementi fuori schermo
    const allElements = Array.from(document.querySelectorAll('body *'));
    for (const el of allElements) {
      if (!isVisible(el)) continue;
      if (isInsideIntentionalHorizontalScroller(el)) continue;
      if (el.closest('[aria-hidden="true"]') && !el.closest('.mobile-drawer') && !el.closest('.mnav')) continue;
      if (el.closest('dialog:not([open])')) continue;

      const r = el.getBoundingClientRect();
      if (r.left < -1.5 || r.right > vw + 1.5) {
        errs.push(`[#2 Elemento Fuori Schermo] (${sLabel}) ${describeEl(el)} left=${Math.round(r.left)}px right=${Math.round(r.right)}px (viewport=${vw}px)`);
      }
    }

    // 3. Controlli principali e hamburger visibili
    const criticalElements = Array.from(document.querySelectorAll(
      'brand-logo, .site-header__brand, .brand, .nav-logo, .site-header__menu-btn, #menu-toggle, .menu-toggle, #menuToggle, .nav-toggle, #burger, .burger, .btn--primary, .btn-primary, .mobile-sticky-bar .btn, .mbar .btn'
    )).filter(isVisible);

    for (const el of criticalElements) {
      if (isInsideIntentionalHorizontalScroller(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.left < -1 || r.right > vw + 1 || r.width < 20 || r.height < 20) {
        errs.push(`[#3 Controllo Principale Non Visibile] (${sLabel}) ${describeEl(el)} rect=(${Math.round(r.left)}, ${Math.round(r.top)}, ${Math.round(r.width)}x${Math.round(r.height)}) su ${vw}x${vh}`);
      }
      if (el.matches('.site-header__menu-btn, #menu-toggle, .menu-toggle, #menuToggle, .nav-toggle, #burger, .burger')) {
        if (r.width < 47 || r.height < 47) {
          errs.push(`[#3 Hamburger < 48x48px] (${sLabel}) ${describeEl(el)} misura ${Math.round(r.width)}x${Math.round(r.height)}px`);
        }
      }
    }

    // 4. Testo o controllo tagliato
    const textAndControlEls = Array.from(document.querySelectorAll(
      'h1, h2, h3, h4, p, a, button, .btn, .chip, input, select, textarea, label, .site-header__brand, .brand'
    )).filter(el => isVisible(el) && !el.matches('.sr, .sr-only, .visually-hidden'));

    for (const el of textAndControlEls) {
      if (isInsideIntentionalHorizontalScroller(el)) continue;
      const st = window.getComputedStyle(el);
      if ((st.overflowX === 'hidden' || st.overflowX === 'clip') && el.scrollWidth > el.clientWidth + 3) {
        if (st.textOverflow !== 'ellipsis') {
          errs.push(`[#4 Testo/Controllo Tagliato] (${sLabel}) ${describeEl(el)} scrollWidth=${el.scrollWidth}px > clientWidth=${el.clientWidth}px`);
        }
      }
    }

    // 5. Sovrapposizione elementi nell'header (o nei controlli visibili del dialog attivo)
    const activeDialog = Array.from(document.querySelectorAll('dialog[open], [role="dialog"]:not([hidden])')).find(isVisible) || null;
    const interactiveScope = activeDialog
      ? Array.from(activeDialog.querySelectorAll('a, button')).filter(isVisible)
      : Array.from(document.querySelectorAll(
          'header a, header button, .site-header a, .site-header button, .onion-header a, .onion-header button, .topbar a, .topbar button'
        )).filter(isVisible);

    for (let i = 0; i < interactiveScope.length; i++) {
      for (let j = i + 1; j < interactiveScope.length; j++) {
        const a = interactiveScope[i];
        const b = interactiveScope[j];
        if (a.contains(b) || b.contains(a)) continue;
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const overlapX = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
        const overlapY = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
        if (overlapX > 2 && overlapY > 2) {
          errs.push(`[#5 Elementi Cliccabili Sovrapposti] (${sLabel}) ${describeEl(a)} copre/interseca ${describeEl(b)}`);
        }
      }
    }

    for (const el of interactiveScope) {
      const r = el.getBoundingClientRect();
      if (r.top >= 0 && r.bottom <= vh && r.left >= 0 && r.right <= vw) {
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const topEl = document.elementFromPoint(cx, cy);
        if (topEl && !el.contains(topEl) && !topEl.contains(el)) {
          errs.push(`[#5 Elemento Cliccabile Coperto] (${sLabel}) ${describeEl(el)} è coperto da ${describeEl(topEl)} a (${Math.round(cx)}, ${Math.round(cy)})`);
        }
      }
    }

    return errs.slice(0, 15);
  }, stateLabel);
}

async function runHomeInteractiveAudit(page, baseUrl, engineLabel, allErrors) {
  const url = `${baseUrl}/index.html`;
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForTimeout(150);

  // Scorre per attivare tutte le immagini lazy e verifica che abbiano naturalWidth > 0
  await page.evaluate(async () => {
    for (const img of Array.from(document.querySelectorAll('img'))) {
      img.loading = 'eager';
      img.scrollIntoView();
    }
    window.scrollTo(0, 0);
    await Promise.all(Array.from(document.querySelectorAll('img')).map(img => {
      if (img.complete) return Promise.resolve();
      return new Promise(res => {
        img.addEventListener('load', res, { once: true });
        img.addEventListener('error', res, { once: true });
        setTimeout(res, 1500);
      });
    }));
  });

  const brokenImgs = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('img')).filter(img => {
      const src = img.getAttribute('src') || '';
      return src && (!img.complete || img.naturalWidth === 0);
    }).map(img => img.getAttribute('src'));
  });
  if (brokenImgs.length > 0) {
    allErrors.push(`[${engineLabel} | index-interactive] Immagini non caricate: ${brokenImgs.join(', ')}`);
  }

  // Accetta/chiude il banner cookie/consenso unificato se visibile per verificare che si chiuda in sicurezza
  const ckBtn = page.locator('#baTrackingBanner .ba-tc-btn--outline, #cookie.show [data-cookie]').first();
  if (await ckBtn.count() > 0 && await ckBtn.isVisible().catch(() => false)) {
    await ckBtn.click({ timeout: 2000 }).catch(() => {});
    await page.waitForTimeout(80);
  }
  await page.evaluate(() => {
    const t = document.getElementById('toaster');
    if (t) t.replaceChildren();
    window.scrollTo(0, 0);
  });

  // Test apertura/chiusura modale preventivo su mobile/desktop
  try {
    await page.locator('.hero-ctas [data-open="quote"]').first().click({ timeout: 2500 });
    await page.waitForTimeout(360);
    const modalErrs = await evaluateViewportState(page, 'quoteModal-aperto');
    for (const e of modalErrs) allErrors.push(`[${engineLabel} | index-modal | ${page.viewportSize().width}x${page.viewportSize().height}] ${e}`);
    await page.locator('#quoteModal [data-close]').first().click({ timeout: 2000 });
    await page.waitForTimeout(60);
  } catch (e) {
    allErrors.push(`[${engineLabel} | index-modal] Errore apertura/chiusura quoteModal: ${e.message}`);
  }

  // Test cambio lingua IT -> EN -> IT + verifica assenza regressioni
  try {
    await page.locator('.lang [data-l="en"]').click({ timeout: 2000 });
    await page.waitForTimeout(80);
    const h1En = await page.locator('h1').textContent();
    if (!h1En || (!h1En.toLowerCase().includes('tuscany') && !h1En.toLowerCase().includes('renovation') && !h1En.toLowerCase().includes('property'))) {
      allErrors.push(`[${engineLabel} | index-i18n] Switch EN non aggiornato su H1: "${h1En}"`);
    }
    const enErrs = await evaluateViewportState(page, 'lang-en');
    for (const e of enErrs) allErrors.push(`[${engineLabel} | index-en-mode | ${page.viewportSize().width}x${page.viewportSize().height}] ${e}`);
    await page.locator('.lang [data-l="it"]').click({ timeout: 2000 });
    await page.waitForTimeout(60);
  } catch (e) {
    allErrors.push(`[${engineLabel} | index-i18n] Errore switch lingua: ${e.message}`);
  }
}

async function runDesktopAndSecurityAudit(browser, baseUrl, allErrors) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await attachOfflineExternalRoute(ctx);
  const page = await ctx.newPage();

  const runtimeErrors = [];
  page.on('pageerror', err => runtimeErrors.push(`pageerror: ${err.message}`));
  page.on('response', res => {
    const u = res.url();
    if (u.startsWith(baseUrl) && res.status() >= 400) {
      runtimeErrors.push(`HTTP ${res.status()} su ${u}`);
    }
  });

  let desktopChecks = 0;
  for (const r of DESKTOP_ROUTES) {
    await page.goto(`${baseUrl}${r}`, { waitUntil: 'load' });
    await page.waitForTimeout(60);
    desktopChecks++;
    const errs = await evaluateViewportState(page, `desktop-1280x800`);
    for (const e of errs) allErrors.push(`[Desktop-1280x800 | ${r}] ${e}`);
  }

  // Interactive Red Team + Estimator + BA + Staircase + XSS Prefill su Desktop
  await page.goto(`${baseUrl}/index.html?citta=${encodeURIComponent('<img src=x onerror=alert(1)>')}&mq=420&tipo=hotel&cliente=${encodeURIComponent('<script>alert(1)</script>')}`, { waitUntil: 'load' });
  await page.waitForTimeout(100);

  let alertFired = false;
  page.on('dialog', () => { alertFired = true; });

  // Estrazione + switch stima hotel -> link preventivo
  const estLink = await page.locator('#estPdfLink').getAttribute('href');
  if (!estLink || !estLink.includes('type=hotel') || !estLink.includes('sqm=420')) {
    allErrors.push(`[Desktop-Interactive] #estPdfLink non aggiornato da prefill (?tipo=hotel&mq=420): ${estLink}`);
  }

  // Test BA tabs, staircase steps, modals, cookies
  await page.locator('.ba-tabs button').nth(1).click();
  await page.locator('.stair-step').nth(2).click();
  await page.locator('[data-open="contract"]').first().click();
  const ctrText = await page.locator('#contractModal').textContent();
  if (!ctrText.includes('150 €') || ctrText.includes('250 €')) {
    allErrors.push('[Desktop-Interactive] #contractModal non riporta penale 150 € aggiornata');
  }
  await page.locator('#contractModal [data-close]').first().click();

  // Verifica prefill XSS su stato-cantiere & kit-commerciale & preventivo-tipo
  for (const xssRoute of [
    `/stato-cantiere.html?cliente=${encodeURIComponent('<script>window.__xss=1</script>')}`,
    `/kit-commerciale.html?cliente=${encodeURIComponent('<img src=x onerror="window.__xss=1">')}`,
    `/preventivo-tipo.html?cliente=${encodeURIComponent('<svg onload="window.__xss=1">')}`
  ]) {
    await page.goto(`${baseUrl}${xssRoute}`, { waitUntil: 'domcontentloaded' });
    const xssTriggered = await page.evaluate(() => Boolean(window.__xss) || document.querySelectorAll('h1 script, #out-tpl-name img, svg[onload]').length > 0);
    if (xssTriggered) {
      allErrors.push(`[RedTeam XSS] Payload XSS eseguito/iniettato come DOM su ${xssRoute}`);
    }
  }

  // Verifica Guida /guida e widget interattivo Dove clicco? (#dcDialog)
  await page.goto(`${baseUrl}/guida`, { waitUntil: 'load' });
  await page.waitForTimeout(80);
  await page.locator('#langSwitch button[data-l="en"]').click();
  const guidaH1En = await page.locator('h1').textContent();
  if (!guidaH1En || !guidaH1En.toLowerCase().includes('where do i click')) {
    allErrors.push(`[Desktop-Guida] Switch EN non aggiornato su H1: "${guidaH1En}"`);
  }
  await page.locator('#langSwitch button[data-l="it"]').click();
  await page.locator('.dc-trigger[data-dove-clicco]').first().click();
  await page.waitForTimeout(80);
  const dcErrs = await evaluateViewportState(page, 'dove-clicco-dialog');
  for (const e of dcErrs) allErrors.push(`[Desktop-DoveClicco | /guida] ${e}`);
  await page.locator('#dcChips button[data-dc-cat="proprietario"]').click();
  const dcCardCount = await page.locator('#dcBody .dc-card').count();
  if (dcCardCount < 1) {
    allErrors.push('[Desktop-DoveClicco] Filtro proprietario non restituisce card');
  }
  await page.locator('#dcClose').click();

  // Verifica flusso 1-tap preventivo-tipo (nessun TypeError su #pt-to-contract rimosso)
  await page.goto(`${baseUrl}/preventivo-tipo.html?type=hotel&city=Firenze&sqm=300`, { waitUntil: 'load' });
  await page.evaluate(() => { window.open = () => null; });
  await page.locator('#btn-accept-quote-1tap').click();
  const ptFeedbackVisible = await page.locator('#accept-quote-feedback').isVisible();
  if (!ptFeedbackVisible) {
    allErrors.push('[Desktop-PreventivoTipo] Feedback 1-tap non visibile dopo click su #btn-accept-quote-1tap');
  }

  // Verifica flusso interattivo Box Investimento su stato-cantiere (mock autenticato /api/pri-auth + /api/pri-ledger + /api/cantiere-media)
  const mockLedgerPayload = {
    authenticated: true,
    clientCode: 'CLI-MOBILE',
    clientName: 'Cliente Test',
    paidCents: 1000000,
    stripeConfigured: true,
    lastUpdatedAt: '2026-12-12T10:00:00.000Z',
    investorProfile: {
      clientCode: 'CLI-MOBILE',
      clientName: 'Cliente Test',
      email: 'cliente@test.it',
      stripeCustomerId: '',
      defaultPaymentMethod: null,
      contract: {
        accepted: false,
        contractVersion: 'TOSCAN-INV-2026-v1',
        acceptedAt: '',
        contractHash: ''
      }
    },
    verifiedProjects: [
      { projectId: 'villa-greve-chianti', name: 'Villa Greve in Chianti', location: 'Greve in Chianti (Chianti)', roiLabel: '15% – 20% ROI annuale', summaryIt: 'Tenuta rurale storica nel Chianti.', dossierUrl: '/dossier/villa-greve-in-chianti.pdf', dossierDownloadName: 'Villa-Greve-in-Chianti-Dossier-Toscan-Costruzioni.pdf', raisedEur: 10000, fundingCapEur: null, manualSoldOut: false, isSoldOut: false },
      { projectId: 'via-della-billona-lucca', name: 'Via della Billona', location: 'Via della Billona, Lucca', roiLabel: '15% – 20% ROI annuale', summaryIt: 'Complesso rurale storico a Lucca.', dossierUrl: '/dossier/via-della-billona-lucca.pdf', dossierDownloadName: 'Via-della-Billona-Lucca-Dossier-Toscan-Costruzioni.pdf', raisedEur: 5000, fundingCapEur: null, manualSoldOut: false, isSoldOut: false },
      { projectId: 'hotel-boutique-firenze', name: 'Hotel Boutique Firenze', location: 'Firenze', roiLabel: '15% – 20% ROI annuale', summaryIt: 'Boutique hotel a Firenze.', dossierUrl: '/dossier/hotel-boutique-firenze.pdf', dossierDownloadName: 'Hotel-Boutique-Firenze-Dossier-Toscan-Costruzioni.pdf', raisedEur: 25000, fundingCapEur: 25000, manualSoldOut: false, isSoldOut: true }
    ],
    investmentBoxes: [
      {
        boxId: 'BOX-REOPENED-1',
        projectId: 'villa-greve-chianti',
        projectName: 'Villa Greve in Chianti',
        projectLocation: 'Greve in Chianti (Chianti)',
        capitalCents: 1000000,
        roiAnnualPercent: 15,
        roiLabel: '15% – 20% ROI annuale',
        interestCents: 150000,
        totalPayoutCents: 1150000,
        paymentTrace: 'pi_test_trace_1',
        closedAt: '2025-01-13T10:00:00.000Z',
        reopenAt: '2026-01-13T10:00:00.000Z',
        status: 'REOPENED'
      },
      {
        boxId: 'BOX-ARCH-1',
        projectId: 'via-della-billona-lucca',
        projectName: 'Via della Billona',
        projectLocation: 'Via della Billona, Lucca',
        capitalCents: 500000,
        roiAnnualPercent: 15,
        roiLabel: '15% – 20% ROI annuale',
        interestCents: 75000,
        totalPayoutCents: 575000,
        paymentTrace: 'pi_test_trace_2',
        closedAt: '2024-05-10T10:00:00.000Z',
        reopenAt: '2025-05-10T10:00:00.000Z',
        status: 'REINVESTED',
        reinvestedIntoBoxId: 'BOX-REOPENED-1'
      }
    ]
  };
  await page.route(`${baseUrl}/api/pri-auth*`, async route => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ authenticated: true, clientCode: 'CLI-MOBILE', role: 'client' }) });
  });
  await page.route(`${baseUrl}/api/cantiere-media*`, async route => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [] }) });
  });
  await page.route(`${baseUrl}/api/pri-funds*`, async route => {
    const req = route.request();
    if (req.method() === 'POST') {
      const payload = JSON.parse(req.postData() || '{}');
      if (payload.action === 'accept_contract') {
        const updated = Object.assign({}, mockLedgerPayload, {
          investorProfile: Object.assign({}, mockLedgerPayload.investorProfile, {
            contract: {
              accepted: true,
              contractVersion: 'TOSCAN-INV-2026-v1',
              acceptedAt: '2026-12-14T10:00:00.000Z',
              contractHash: 'c'.repeat(64),
              acceptedByName: payload.fullName || 'Cliente Test',
              acceptedByEmail: payload.email || 'cliente@test.it'
            }
          })
        });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            action: 'accept_contract',
            contract: updated.investorProfile.contract,
            emailSent: true,
            summary: updated
          })
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, url: `${baseUrl}/stato-cantiere.html` }) });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, investorProfile: mockLedgerPayload.investorProfile, verifiedProjects: mockLedgerPayload.verifiedProjects })
    });
  });
  await page.route(`${baseUrl}/api/pri-ledger*`, async route => {
    if (route.request().method() === 'POST') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          action: 'cashout',
          message: 'I frutti del tuo investimento sono in cammino!',
          box: Object.assign({}, mockLedgerPayload.investmentBoxes[0], { status: 'CASHED_OUT_REQUESTED' }),
          summary: Object.assign({}, mockLedgerPayload, {
            investmentBoxes: [
              Object.assign({}, mockLedgerPayload.investmentBoxes[0], { status: 'CASHED_OUT_REQUESTED' }),
              mockLedgerPayload.investmentBoxes[1]
            ]
          })
        })
      });
    } else {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mockLedgerPayload) });
    }
  });
  await page.goto(`${baseUrl}/stato-cantiere.html`, { waitUntil: 'load' });
  await page.evaluate(() => { try { sessionStorage.setItem('tc_pri_token', 'mock.token'); } catch (_) {} });
  await page.goto(`${baseUrl}/stato-cantiere.html`, { waitUntil: 'load' });
  await page.waitForSelector('[data-box-action="reinvest"]');

  // Verifica Inbox Zero: Archivio / Running collassato di default
  const archiveHiddenDefault = await page.locator('#pri-archive-list').isHidden();
  if (!archiveHiddenDefault) {
    allErrors.push('[Desktop-StatoCantiere] Archivio / Running deve essere collassato di default');
  }
  await page.locator('#pri-archive-toggle').click();
  if (!(await page.locator('#pri-archive-list').isVisible())) {
    allErrors.push('[Desktop-StatoCantiere] Archivio / Running non espandibile al click');
  }

  // Verifica apertura Reinvesti & chiusura Escape su desktop + 320x568
  await page.locator('[data-box-action="reinvest"]').first().click();
  for (const e of await evaluateViewportState(page, 'stato-cantiere-reinvest-desktop')) {
    allErrors.push(`[Desktop-StatoCantiere | reinvest] ${e}`);
  }
  await page.keyboard.press('Escape');

  // Verifica apertura Incassa -> submit IBAN valido -> popup "I frutti del tuo investimento sono in cammino!"
  await page.locator('[data-box-action="cashout"]').first().click();
  for (const e of await evaluateViewportState(page, 'stato-cantiere-cashout-desktop')) {
    allErrors.push(`[Desktop-StatoCantiere | cashout] ${e}`);
  }
  await page.fill('#cashout-holder', 'Mario Rossi');
  const testIban = ['IT', '60', 'X', '05428', '11101', '000000123456'].join('');
  await page.fill('#cashout-iban', testIban);
  await page.locator('#btn-confirm-cashout').click();
  await page.waitForSelector('#pri-cashout-success-modal:not([hidden])');
  const popupText = await page.locator('#cashout-success-title').textContent();
  if (!popupText || !popupText.includes('I frutti del tuo investimento sono in cammino!')) {
    allErrors.push('[Desktop-StatoCantiere] Popup conferma incasso non mostra la frase esatta richiesta');
  }
  for (const e of await evaluateViewportState(page, 'stato-cantiere-popup-desktop')) {
    allErrors.push(`[Desktop-StatoCantiere | popup] ${e}`);
  }
  await page.locator('#btn-close-cashout-success').click();

  // Verifica 3 PDF dossier links, bottone in alto Aggiungi fondi + Metodo predefinito, stato neutro 0 foto e modale Aggiungi fondi desktop
  const mediaErrVisibleDesktop = await page.locator('#pri-cantiere-media-error').isVisible();
  if (mediaErrVisibleDesktop) {
    allErrors.push('[Desktop-StatoCantiere] Box errore foto visibile con 0 foto');
  }
  const dossierLinkCount = await page.locator('#pri-verified-projects-grid a[href^="/dossier/"]').count();
  if (dossierLinkCount < 6) {
    allErrors.push(`[Desktop-StatoCantiere] Attesi almeno 6 link dossier (Apri + Scarica x 3 progetti), trovati ${dossierLinkCount}`);
  }
  await page.locator('#btn-open-add-funds').click();
  await page.waitForSelector('#pri-add-funds-modal:not([hidden])');
  for (const e of await evaluateViewportState(page, 'stato-cantiere-add-funds-desktop')) {
    allErrors.push(`[Desktop-StatoCantiere | add-funds] ${e}`);
  }
  const soldOutChipDisabled = await page.locator('#add-funds-project-chips [data-add-project="hotel-boutique-firenze"]').isDisabled();
  if (!soldOutChipDisabled) {
    allErrors.push('[Desktop-StatoCantiere] Chip SOLD OUT non disabilitato nel modale Aggiungi fondi');
  }
  await page.fill('#contract-signer-name', 'Cliente Test');
  await page.fill('#contract-signer-email', 'cliente@test.it');
  await page.check('#contract-accept-checkbox');
  await page.locator('#btn-accept-contract').click();
  await page.waitForSelector('#modal-contract-accepted-strip:not([hidden])');
  await page.locator('#btn-close-add-funds').click();
  await page.unroute(`${baseUrl}/api/**`);

  if (alertFired) allErrors.push('[RedTeam XSS] Dialog JS inatteso attivato');
  for (const re of runtimeErrors) allErrors.push(`[Runtime/404] ${re}`);

  await ctx.close();
  return desktopChecks;
}

async function runMobileChecks() {
  console.log('=== AVVIO CONTROLLO: IL DESIGN NON SI TAGLIA MAI (Playwright Chromium Android + WebKit iPhone + Desktop 1280x800) ===');

  const staticViolations = runStaticCodeAudit();
  console.log(`[Fase 1 - Audit Statico] ${staticViolations.length} violazioni statiche rilevate.`);

  const { server, port } = await startStaticServer(ROOT_DIR);
  const baseUrl = `http://127.0.0.1:${port}`;
  const allErrors = [...staticViolations];

  const engines = [
    {
      name: 'Chromium-Android',
      launcher: chromium,
      launchOpts: { headless: true },
      deviceBase: devices['Pixel 7']
    },
    {
      name: 'WebKit-iPhone',
      launcher: webkit,
      launchOpts: { headless: true },
      deviceBase: devices['iPhone 14']
    }
  ];

  let totalChecks = 0;

  try {
    for (const eng of engines) {
      let browser;
      try {
        browser = await eng.launcher.launch(eng.launchOpts);
      } catch (launchErr) {
        if (eng.name === 'Chromium-Android') {
          browser = await eng.launcher.launch({ ...eng.launchOpts, channel: 'chrome' });
        } else {
          throw launchErr;
        }
      }

      try {
        for (const vp of VIEWPORTS) {
          const context = await browser.newContext({
            ...eng.deviceBase,
            viewport: { width: vp.width, height: vp.height },
            isMobile: vp.width < 768
          });
          await attachOfflineExternalRoute(context);
          const page = await context.newPage();

          const local404s = [];
          page.on('response', res => {
            if (res.url().startsWith(baseUrl) && res.status() >= 400) {
              local404s.push(`HTTP ${res.status()} ${res.url()}`);
            }
          });
          page.on('pageerror', err => {
            if (!err.message.includes('supabase') && !err.message.includes('Failed to fetch')) {
              allErrors.push(`[${eng.name} | ${vp.label} | JS Error] ${err.message}`);
            }
          });

          for (const route of ROUTES_ALL) {
            const shouldRun = route.fullMatrix || vp.label === '320x568' || vp.label === '390x844' || vp.label === '844x390';
            if (!shouldRun) continue;

            const fullUrl = `${baseUrl}${route.url}`;
            const tag = `[${eng.name} | ${route.name} | ${vp.label}]`;

            await page.goto(fullUrl, { waitUntil: 'domcontentloaded' });
            totalChecks++;

            if (!route.skipCssStatic) {
              const closedErrs = await evaluateViewportState(page, 'chiuso');
              for (const e of closedErrs) allErrors.push(`${tag} ${e}`);
            }

            // Se è presente il banner consenso iniziale, chiudilo prima di aprire il drawer menu
            const tcBannerBtn = page.locator('#baTrackingBanner .ba-tc-btn--outline').first();
            if (await tcBannerBtn.count() > 0 && await tcBannerBtn.isVisible().catch(() => false)) {
              await tcBannerBtn.click({ timeout: 1500 }).catch(() => {});
              await page.waitForTimeout(40);
            }

            if (route.hasMenu && vp.width <= 1024) {
              const btn = page.locator('#burger, .burger, #menu-toggle, .menu-toggle, #menuToggle, .site-header__menu-btn, .nav-toggle').first();
              if (await btn.isVisible()) {
                try {
                  await btn.click({ timeout: 2500 });
                  await page.waitForTimeout(100);
                  const openErrs = await evaluateViewportState(page, 'menu-aperto');
                  for (const e of openErrs) allErrors.push(`${tag} ${e}`);

                  const menuLinksOk = await page.evaluate(() => {
                    const drawer = document.querySelector('#mnav, .mnav, #mobile-menu, .mobile-menu, #mobileDrawer, .mobile-drawer');
                    if (!drawer) return true;
                    const r = drawer.getBoundingClientRect();
                    return r.left >= -1 && r.right <= document.documentElement.clientWidth + 1;
                  });
                  if (!menuLinksOk) {
                    allErrors.push(`${tag} [#3 Menu Aperto Fuori Schermo] Il menu mobile aperto esce dai bordi dello schermo`);
                  }
                  await btn.click({ timeout: 1500 });
                } catch (clickErr) {
                  allErrors.push(`${tag} [#5 Hamburger Non Cliccabile] ${String(clickErr.message || clickErr).split('\n')[0]}`);
                }
              }
            }

            if (route.hasCipolla && (vp.label === '320x568' || vp.label === '844x390')) {
              const boxMock = {
                authenticated: true,
                clientCode: 'CLI-MOB',
                clientName: 'Cliente Mobile',
                paidCents: 1000000,
                stripeConfigured: true,
                lastUpdatedAt: '2026-12-12T10:00:00.000Z',
                investorProfile: {
                  clientCode: 'CLI-MOB',
                  clientName: 'Cliente Mobile',
                  email: 'mobile@test.it',
                  stripeCustomerId: '',
                  defaultPaymentMethod: null,
                  contract: { accepted: false, contractVersion: 'TOSCAN-INV-2026-v1', acceptedAt: '', contractHash: '' }
                },
                verifiedProjects: [
                  { projectId: 'villa-greve-chianti', name: 'Villa Greve in Chianti', location: 'Greve in Chianti (Chianti)', roiLabel: '15% – 20% ROI annuale', summaryIt: 'Tenuta rurale storica nel Chianti.', dossierUrl: '/dossier/villa-greve-in-chianti.pdf', dossierDownloadName: 'Villa-Greve-in-Chianti-Dossier-Toscan-Costruzioni.pdf', raisedEur: 10000, fundingCapEur: null, manualSoldOut: false, isSoldOut: false },
                  { projectId: 'via-della-billona-lucca', name: 'Via della Billona', location: 'Via della Billona, Lucca', roiLabel: '15% – 20% ROI annuale', summaryIt: 'Complesso rurale storico a Lucca.', dossierUrl: '/dossier/via-della-billona-lucca.pdf', dossierDownloadName: 'Via-della-Billona-Lucca-Dossier-Toscan-Costruzioni.pdf', raisedEur: 5000, fundingCapEur: null, manualSoldOut: false, isSoldOut: false },
                  { projectId: 'hotel-boutique-firenze', name: 'Hotel Boutique Firenze', location: 'Firenze', roiLabel: '15% – 20% ROI annuale', summaryIt: 'Boutique hotel a Firenze.', dossierUrl: '/dossier/hotel-boutique-firenze.pdf', dossierDownloadName: 'Hotel-Boutique-Firenze-Dossier-Toscan-Costruzioni.pdf', raisedEur: 25000, fundingCapEur: 25000, manualSoldOut: false, isSoldOut: true }
                ],
                investmentBoxes: [
                  {
                    boxId: 'BOX-MOB-1',
                    projectId: 'villa-greve-chianti',
                    projectName: 'Villa Greve in Chianti',
                    projectLocation: 'Greve in Chianti (Chianti)',
                    capitalCents: 1000000,
                    roiAnnualPercent: 15,
                    roiLabel: '15% – 20% ROI annuale',
                    interestCents: 150000,
                    totalPayoutCents: 1150000,
                    paymentTrace: 'pi_mob_1',
                    closedAt: '2025-01-13T10:00:00.000Z',
                    reopenAt: '2026-01-13T10:00:00.000Z',
                    status: 'REOPENED'
                  }
                ]
              };
              await page.route(`${baseUrl}/api/pri-auth*`, r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ authenticated: true, clientCode: 'CLI-MOB', role: 'client' }) }));
              await page.route(`${baseUrl}/api/cantiere-media*`, r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ projects: [] }) }));
              await page.route(`${baseUrl}/api/pri-funds*`, r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, investorProfile: boxMock.investorProfile, verifiedProjects: boxMock.verifiedProjects }) }));
              await page.route(`${baseUrl}/api/pri-ledger*`, r => {
                if (r.request().method() === 'POST') {
                  return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, action: 'cashout', message: 'I frutti del tuo investimento sono in cammino!', box: boxMock.investmentBoxes[0], summary: boxMock }) });
                }
                return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(boxMock) });
              });
              await page.goto(`${fullUrl}`, { waitUntil: 'domcontentloaded' });
              await page.evaluate(() => { try { sessionStorage.setItem('tc_pri_token', 'mock.token'); } catch (_) {} });
              await page.goto(`${fullUrl}`, { waitUntil: 'load' });
              await page.waitForSelector('[data-box-action="reinvest"]');
              await page.locator('[data-box-action="reinvest"]').first().click();
              for (const e of await evaluateViewportState(page, 'modal-reinvest')) allErrors.push(`${tag} ${e}`);
              await page.locator('#btn-close-reinvest').click();

              await page.locator('[data-box-action="cashout"]').first().click();
              for (const e of await evaluateViewportState(page, 'modal-cashout')) allErrors.push(`${tag} ${e}`);
              await page.fill('#cashout-holder', 'Mario Rossi');
              await page.fill('#cashout-iban', ['IT', '60', 'X', '05428', '11101', '000000123456'].join(''));
              await page.locator('#btn-confirm-cashout').click();
              await page.waitForSelector('#pri-cashout-success-modal:not([hidden])');
              for (const e of await evaluateViewportState(page, 'popup-incasso')) allErrors.push(`${tag} ${e}`);
              await page.locator('#btn-close-cashout-success').click();

              await page.locator('#btn-open-add-funds').click();
              await page.waitForSelector('#pri-add-funds-modal:not([hidden])');
              for (const e of await evaluateViewportState(page, 'modal-aggiungi-fondi')) allErrors.push(`${tag} ${e}`);
              await page.locator('#btn-close-add-funds').click();

              await page.unroute(`${baseUrl}/api/**`);
            }
          }

          if (vp.label === '320x568' || vp.label === '390x844') {
            await runHomeInteractiveAudit(page, baseUrl, eng.name, allErrors);
            totalChecks++;
          }

          if (local404s.length) {
            for (const nf of local404s) allErrors.push(`[${eng.name} | ${vp.label} | 404] ${nf}`);
          }

          await context.close();
        }

        if (eng.name === 'Chromium-Android') {
          totalChecks += await runDesktopAndSecurityAudit(browser, baseUrl, allErrors);

          // Verifica degrado sicuro quando Holding shared/v1 e offline/bloccato (fallback light-DOM su <brand-logo>)
          const offlineCtx = await browser.newContext({
            ...eng.deviceBase,
            viewport: { width: 320, height: 568 },
            isMobile: true
          });
          await attachOfflineExternalRoute(offlineCtx, { abortShared: true });
          const offlinePage = await offlineCtx.newPage();
          const offlineJsErrors = [];
          offlinePage.on('pageerror', err => offlineJsErrors.push(err.message));
          for (const routePath of ['/accedi.html', '/stato-cantiere.html']) {
            await offlinePage.goto(`${baseUrl}${routePath}`, { waitUntil: 'domcontentloaded' });
            totalChecks++;
            const errs = await evaluateViewportState(offlinePage, 'holding-offline-320x568');
            for (const e of errs) allErrors.push(`[Offline-Fallback | ${routePath} | 320x568] ${e}`);
            const fallbackVisible = await offlinePage.locator('brand-logo a').first().isVisible().catch(() => false);
            if (!fallbackVisible) {
              allErrors.push(`[Offline-Fallback | ${routePath}] Fallback <brand-logo> non visibile con Holding offline`);
            }
          }
          for (const je of offlineJsErrors) {
            allErrors.push(`[Offline-Fallback | JS Error] ${je}`);
          }
          await offlineCtx.close();
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    server.close();
  }

  console.log(`\nControlli completati: ${totalChecks} combinazioni (Pagine x Dimensioni x Motori + Desktop + Red Team Interattivo).`);
  if (allErrors.length > 0) {
    console.error(`\nTEST FALLITO CON ${allErrors.length} PROBLEMI RILEVATI:`);
    for (const err of allErrors.slice(0, 120)) {
      console.error('  -', err);
    }
    if (allErrors.length > 120) {
      console.error(`  ... e altri ${allErrors.length - 120} problemi.`);
    }
    process.exit(1);
  } else {
    console.log('\nTUTTI I CONTROLLI SUPERATI CON 0 ERRORI SU CHROMIUM (ANDROID), WEBKIT (IPHONE) E DESKTOP 1280x800!');
    process.exit(0);
  }
}

runMobileChecks().catch(err => {
  console.error('Errore fatale durante check:mobile:', err);
  process.exit(1);
});
