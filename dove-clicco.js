(function () {
  'use strict';

  var FLOWS = [
    {
      id: 'studio-48h',
      cat: 'proprietario',
      url: '/#contatti',
      badge: { it: 'Proprietario · Gratis 48h', en: 'Owner · Free 48h' },
      title: { it: 'Richiedi lo studio di fattibilità gratuito', en: 'Request the free 48h feasibility study' },
      where: { it: 'Home → Studio di fattibilità', en: 'Home → Free 48h Feasibility Study' },
      steps: {
        it: [
          'In alto a destra clicca "Studio di fattibilità" (oppure su mobile tocca "Apri il menu" → "Studio di fattibilità gratuito in 48h").',
          'Scegli il tipo di immobile (Appartamenti, Hotel, Agriturismo o Cambio d\'uso), inserisci comune e m².',
          'Inserisci nome, telefono o WhatsApp, accetta la privacy e clicca "Prepara la richiesta".'
        ],
        en: [
          'Top right click "Feasibility study" (or on mobile tap the menu button → "Free feasibility study in 48h").',
          'Choose property type, enter town in Tuscany and approximate m².',
          'Enter your name and phone/WhatsApp, accept privacy and click "Prepare the request".'
        ]
      },
      cta: { it: 'Vai al modulo 48h', en: 'Go to 48h form' }
    },
    {
      id: 'stima-rapida',
      cat: 'stima',
      url: '/#stima',
      badge: { it: 'Stima €/m² · 5 SAL', en: '€/m² Estimate · 5 Steps' },
      title: { it: 'Calcola stima al m² e ripartizione 5 SAL', en: 'Calculate €/m² estimate & 5-step split' },
      where: { it: 'Home → Sezione 09 Stima rapida', en: 'Home → Quick estimate' },
      steps: {
        it: [
          'Scorri alla sezione "Stima rapida in 3 domande" (su mobile: "Apri il menu" → "05 Stima rapida").',
          'Seleziona tipologia (1.350–2.400 €/m²), regola i metri quadri (80–2.000 m²) e il livello di intervento.',
          'Leggi totale indicativo, durata e quota per ciascuno dei 5 SAL (15%·25%·25%·25%·10%).'
        ],
        en: [
          'Scroll to "Quick estimate in 3 questions" (or tap the menu → "Quick estimate").',
          'Pick property type (€1,350–2,400/m²), adjust m² (80–2,000 m²) and intervention level.',
          'Read the indicative total, months and 5-step payment split (15%·25%·25%·25%·10%).'
        ]
      },
      cta: { it: 'Apri la stima rapida', en: 'Open quick estimate' }
    },
    {
      id: 'preventivo-pdf',
      cat: 'stima',
      url: '/preventivo-tipo',
      badge: { it: 'PDF · Distinta Voci', en: 'PDF · Cost Breakdown' },
      title: { it: 'Apri o stampa il Preventivo Standard PDF', en: 'Open or print the Standard PDF Quote' },
      where: { it: 'Footer → Preventivo tipo (/preventivo-tipo)', en: 'Footer → Sample quote (/preventivo-tipo)' },
      steps: {
        it: [
          'Dalla stima rapida clicca "Apri la distinta voci analitica in PDF" oppure dal footer scegli "Preventivo tipo".',
          'Verifica i capitoli di spesa parametrica al m² e la ripartizione in 5 SAL.',
          'Clicca "Stampa / Salva PDF" nell\'intestazione per scaricare il documento.'
        ],
        en: [
          'From the quick estimate click "Open detailed PDF cost breakdown" or open /preventivo-tipo from the footer.',
          'Review the itemized €/m² breakdown and 5-step payment plan.',
          'Click "Stampa / Salva PDF" in the header to save or print.'
        ]
      },
      cta: { it: 'Apri Preventivo PDF', en: 'Open PDF Quote' }
    },
    {
      id: 'masterclass-150',
      cat: 'proprietario',
      url: '/#percorso',
      badge: { it: 'Step 1 · 150 € scalati', en: 'Step 1 · €150 credited' },
      title: { it: 'Prenota la Masterclass di Cantiere (60 min 1-to-1)', en: 'Book the 1-to-1 Site Masterclass (€150 credited)' },
      where: { it: 'Home → Gradino 1 · oppure Blog (/blog)', en: 'Home → Step 1 · or Blog (/blog)' },
      steps: {
        it: [
          'In Home scorri a "Non firmi un cantiere al buio: sali un gradino alla volta" e clicca "Gradino 1 · Masterclass di Cantiere".',
          'Clicca "Prenota la Masterclass con l\'esperto" e scegli tra 1A Geometra, 1B Business plan e banche, 1C 5 SAL, 1D Pre-Sales.',
          'In alternativa apri /blog per consultare i 4 esperti e prenotare la fascia oraria.'
        ],
        en: [
          'Scroll to the 5-step path on Home and select "Step 1 · Site Masterclass".',
          'Click "Book the Masterclass with the expert" and pick 1A Surveyor, 1B Business plan, 1C 5 payments, or 1D Pre-sales.',
          'Alternatively open /blog to view all 4 experts and time slots.'
        ]
      },
      cta: { it: 'Vai al percorso Step 1–5', en: 'Go to Step 1–5 path' }
    },
    {
      id: 'capital-raising',
      cat: 'investitore',
      url: '/capital-raising',
      badge: { it: 'Investitore · Struttura PRI', en: 'Investor · PRI Structure' },
      title: { it: 'Esplora Capital Raising & Villa Chianti (#1)', en: 'Explore Capital Raising & Villa Chianti (#1)' },
      where: { it: 'Menu → Capital Raising (/capital-raising)', en: 'Menu → Capital Raising (/capital-raising)' },
      steps: {
        it: [
          'Clicca "Capital Raising" nel menu principale in alto (o nel menu mobile).',
          'Consulta i 4 pilastri PRI, le schede di Villa Chianti (#1) e gli accordion su budget, tempi e conformità TUF.',
          'Target 15%–20% annuo meramente indicativo e non garantito, subordinato alle verifiche R5 e KYC.'
        ],
        en: [
          'Click "Capital Raising" in the main navigation bar (or mobile menu).',
          'Review the 4 PRI pillars, Villa Chianti (#1) figures and due-diligence accordions.',
          'Indicative 15%–20% annual target is non-guaranteed and subject to R5 and KYC checks.'
        ]
      },
      cta: { it: 'Apri Capital Raising', en: 'Open Capital Raising' }
    },
    {
      id: 'simulatore-pri',
      cat: 'investitore',
      url: '/capital-raising#simula',
      badge: { it: 'Simulatore · Dossier', en: 'Simulator · Dossier' },
      title: { it: 'Simula la quota PRI e richiedi il Dossier', en: 'Simulate PRI ticket & request the Dossier' },
      where: { it: 'Capital Raising → Simula la tua quota / Richiedi dossier', en: 'Capital Raising → Simulate your ticket / Request dossier' },
      steps: {
        it: [
          'Su /capital-raising clicca "Simula la tua quota" per scegliere importo (min. € 10.000), ROI scenario e cicli (1–3).',
          'Clicca "Richiedi dossier & qualifica" per scorrere al modulo in fondo pagina.',
          'Inserisci nome, email, profilo e fascia indicativa, accetta la Privacy GDPR e clicca "Invia richiesta dossier".'
        ],
        en: [
          'On /capital-raising click "Simulate your ticket" to set ticket (min €10,000), ROI scenario and cycles (1–3).',
          'Click "Request dossier & eligibility" to jump to the dossier form.',
          'Fill name, email, profile and range, accept GDPR privacy and click "Submit dossier request".'
        ]
      },
      cta: { it: 'Apri simulatore PRI', en: 'Open PRI simulator' }
    },
    {
      id: 'progetti-claudia',
      cat: 'documenti',
      url: '/villa-claudia',
      badge: { it: 'Casi Studio · Villa Claudia', en: 'Case Studies · Villa Claudia' },
      title: { it: 'Guarda Progetti, Prima/Dopo e Villa Claudia', en: 'View Projects, Before/After & Villa Claudia' },
      where: { it: 'Menu → Progetti · Footer → Villa Claudia / Casi studio', en: 'Menu → Projects · Footer → Villa Claudia / Case studies' },
      steps: {
        it: [
          'In Home clicca "Progetti" e tocca una scheda per aprire i dettagli, oppure usa lo slider "Prima e dopo".',
          'Per i casi studio completi apri "Casi studio prima/dopo" (/foglio-lavori) dal footer.',
          'Per il progetto esecutivo di Montespertoli (FI) apri "Villa Claudia" (/villa-claudia).'
        ],
        en: [
          'On Home click "Projects" and tap any card to open project specs, or drag the "Before and after" slider.',
          'Open /foglio-lavori for full case studies.',
          'Open /villa-claudia for the Montespertoli (FI) subdivision case.'
        ]
      },
      cta: { it: 'Apri Villa Claudia', en: 'Open Villa Claudia' }
    },
    {
      id: 'contratto-cantiere',
      cat: 'documenti',
      url: '/data-room',
      badge: { it: 'Contratto 5 SAL · Polizze', en: '5-Step Contract · Insurance' },
      title: { it: 'Consulta Contratto Tipo, Polizze e Stato Cantiere', en: 'Review Standard Contract, Policies & Site Portal' },
      where: { it: 'Footer → Contratto tipo e polizze (/data-room)', en: 'Footer → Standard contract and insurance (/data-room)' },
      steps: {
        it: [
          'In Home clicca "Leggi le clausole del contratto tipo" oppure nel footer clicca "Contratto tipo e polizze" (/data-room).',
          'Trovi Prezzo Chiuso Toscan, 5 SAL, penale 150 €/gg (max 5%), DURC, CAR/RC e Garanzia Decennale art. 1669 c.c.',
          'Per la vista avanzamento lavori per committenti apri "Portale stato cantiere 5 SAL" (/stato-cantiere).'
        ],
        en: [
          'On Home click "Read the key clauses of the standard contract" or open /data-room from the footer.',
          'Review Toscan Fixed Price, 5 payments, €150/day penalty (max 5%), CAR/RC insurance and 10-year warranty.',
          'For the 5-step site status portal open /stato-cantiere.'
        ]
      },
      cta: { it: 'Apri Data Room', en: 'Open Data Room' }
    },
    {
      id: 'partner-kit',
      cat: 'documenti',
      url: '/partner',
      badge: { it: 'B2B · Partner & Kit', en: 'B2B · Partners & Kit' },
      title: { it: 'Programma Partner, Kit Commerciale e Guide Locali', en: 'Partner Programme, Commercial Kit & Regional Guides' },
      where: { it: 'Footer → Programma partner (/partner) · /kit-commerciale', en: 'Footer → Partner programme (/partner) · /kit-commerciale' },
      steps: {
        it: [
          'Per studi di architettura, geometri, agenzie e property manager clicca "Programma partner" (/partner) nel footer.',
          'Per la scheda commerciale operativa apri /kit-commerciale.',
          'Per tutte le guide regionali (Firenze, Chianti, Siena, Versilia, Maremma) e la mappa completa visita /guida.'
        ],
        en: [
          'For architects, surveyors, agencies and property managers open "Partner programme" (/partner) in the footer.',
          'For the commercial role sheet open /kit-commerciale.',
          'For all regional guides and the interactive map visit /guida.'
        ]
      },
      cta: { it: 'Apri Programma Partner', en: 'Open Partner Programme' }
    }
  ];

  var CATS = [
    { id: 'tutti', it: 'Tutti i flussi', en: 'All flows' },
    { id: 'proprietario', it: 'Proprietario', en: 'Owner' },
    { id: 'stima', it: 'Stima & PDF', en: 'Estimate & PDF' },
    { id: 'investitore', it: 'Investitore PRI', en: 'Investor PRI' },
    { id: 'documenti', it: 'Documenti & Partner', en: 'Docs & Partners' }
  ];

  var COPY = {
    it: {
      barLabel: 'Orientamento rapido · Toscan Costruzioni',
      barBtn: 'Dove clicco?',
      barGuide: 'Apri guida completa',
      eyebrow: 'Mappa interattiva pubblica · Zero AI esterna',
      title: 'Dove clicco sul sito?',
      sub: 'Scegli cosa vuoi fare o cerca un pulsante: trovi subito dove cliccare su desktop e telefono.',
      closeLbl: 'Chiudi guida Dove clicco?',
      searchPh: 'Cerca: preventivo, Villa Claudia, 5 SAL, Capital Raising, Masterclass...',
      searchLbl: 'Cerca un percorso o pulsante del sito',
      empty: 'Nessun percorso trovato per questa ricerca. Prova con "preventivo", "Capital Raising" o "fattibilità".',
      fullGuide: 'Apri pagina Guida completa (/guida)',
      navHint: 'Percorso:',
      openTarget: 'Apri'
    },
    en: {
      barLabel: 'Quick orientation · Toscan Costruzioni',
      barBtn: 'Where do I click?',
      barGuide: 'Open full guide',
      eyebrow: 'Public interactive map · Static local guide',
      title: 'Where do I click?',
      sub: 'Pick what you want to do or search a button to find the exact path on desktop and mobile.',
      closeLbl: 'Close Where do I click guide',
      searchPh: 'Search: quote, Villa Claudia, Capital Raising, Masterclass...',
      searchLbl: 'Search a site path or button',
      empty: 'No matching path found. Try "quote", "Capital Raising" or "feasibility".',
      fullGuide: 'Open full Guide page (/guida)',
      navHint: 'Path:',
      openTarget: 'Open'
    }
  };

  function getLang() {
    var l = (document.documentElement.lang || 'it').toLowerCase();
    return l.indexOf('en') === 0 ? 'en' : 'it';
  }

  function svgIcon(kind) {
    var ns = 'http://www.w3.org/2000/svg';
    var s = document.createElementNS(ns, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '1.7');
    s.setAttribute('stroke-linecap', 'round');
    s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true');
    if (kind === 'compass') {
      var c = document.createElementNS(ns, 'circle');
      c.setAttribute('cx', '12'); c.setAttribute('cy', '12'); c.setAttribute('r', '9');
      var p = document.createElementNS(ns, 'polygon');
      p.setAttribute('points', '15.5,8.5 13.5,13.5 8.5,15.5 10.5,10.5');
      s.appendChild(c); s.appendChild(p);
    } else if (kind === 'close') {
      var p1 = document.createElementNS(ns, 'path');
      p1.setAttribute('d', 'M6 6l12 12M18 6 6 18');
      s.appendChild(p1);
    } else {
      var p2 = document.createElementNS(ns, 'path');
      p2.setAttribute('d', 'M5 12h14M13 6l6 6-6 6');
      s.appendChild(p2);
    }
    return s;
  }

  function injectStyles() {
    if (document.getElementById('dc-widget-styles')) return;
    var css = [
      '.dc-bar{width:100%;max-width:var(--maxw,1200px);margin:0 auto 24px;padding:14px 18px;background:var(--paper);color:var(--ink);border:1px solid var(--line);border-left:4px solid var(--terracotta-strong,var(--terracotta));border-radius:var(--radius,2px);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 16px;font-family:var(--sans,var(--font-sans));box-sizing:border-box}',
      '.dc-bar-txt{display:grid;gap:2px;min-width:0}',
      '.dc-bar-k{font-size:.8125rem;font-weight:600;letter-spacing:.03em;color:var(--olive)}',
      '.dc-bar-title{font-family:var(--serif,var(--font-serif));font-size:1.25rem;line-height:1.2;color:var(--ink)}',
      '.dc-bar-actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px;min-width:0}',
      '.dc-trigger{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:8px 16px;border-radius:var(--radius,2px);background:var(--ink);color:var(--stone);border:1px solid var(--ink);font:500 .9375rem/1.2 var(--sans,var(--font-sans));cursor:pointer;max-width:100%;white-space:normal;text-align:center}',
      '.dc-trigger:hover{background:var(--terracotta-strong,var(--terracotta));border-color:var(--terracotta-strong,var(--terracotta))}',
      '.dc-trigger svg,.dc-link svg,.dc-cta svg,.dc-close svg{width:18px;height:18px;flex:0 0 18px}',
      '.dc-bar a.dc-link{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:44px;padding:8px 14px;border-radius:var(--radius,2px);border:1px solid var(--border-control,var(--muted));color:var(--ink);background:var(--stone);font:500 .9375rem/1.2 var(--sans,var(--font-sans));text-decoration:none;max-width:100%;white-space:normal;text-align:center}',
      '.dc-bar a.dc-link:hover{border-color:var(--ink);background:var(--paper);color:var(--ink);text-decoration:none}',
      '.dc-dialog{width:min(720px,calc(100% - 24px));max-width:none;max-height:90dvh;padding:0;margin:auto;border:1px solid var(--line);border-radius:var(--radius,2px);background:var(--stone);color:var(--ink);font-family:var(--sans,var(--font-sans));overflow:hidden;box-sizing:border-box}',
      '.dc-dialog::backdrop{background:color-mix(in srgb,var(--ink) 66%,transparent);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px)}',
      '.dc-shell{display:flex;flex-direction:column;max-height:90dvh;min-width:0}',
      '.dc-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px 18px 12px;background:var(--paper);border-bottom:1px solid var(--line)}',
      '.dc-head-copy{min-width:0}',
      '.dc-eyebrow{font-size:.78rem;font-weight:600;letter-spacing:.05em;color:var(--olive)}',
      '.dc-title{font-family:var(--serif,var(--font-serif));font-size:clamp(1.45rem,1.2rem + 1vw,2rem);line-height:1.15;color:var(--ink);margin:2px 0 4px}',
      '.dc-sub{font-size:.92rem;line-height:1.45;color:var(--muted);margin:0}',
      '.dc-close{width:48px;height:48px;min-width:48px;min-height:48px;flex:0 0 48px;display:grid;place-items:center;border:1px solid var(--border-control,var(--muted));border-radius:var(--radius,2px);background:var(--stone);color:var(--ink);cursor:pointer}',
      '.dc-close:hover{background:var(--ink);color:var(--stone)}',
      '.dc-controls{padding:12px 18px;background:var(--paper);border-bottom:1px solid var(--line);display:grid;gap:10px}',
      '.dc-search{width:100%;min-height:44px;padding:10px 14px;border:1px solid var(--border-control,var(--muted));border-radius:var(--radius,2px);background:var(--stone);color:var(--ink);font:400 .95rem/1.3 var(--sans,var(--font-sans));box-sizing:border-box}',
      '.dc-chips{display:flex;flex-wrap:wrap;gap:8px}',
      '.dc-chip{min-height:44px;padding:8px 14px;border:1px solid var(--border-control,var(--muted));border-radius:var(--radius,2px);background:var(--stone);color:var(--ink);font:500 .875rem/1.2 var(--sans,var(--font-sans));cursor:pointer;text-align:left;max-width:100%}',
      '.dc-chip[aria-pressed="true"]{background:var(--ink);color:var(--stone);border-color:var(--ink)}',
      '.dc-body{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:14px 18px;display:grid;gap:12px}',
      '.dc-card{background:var(--paper);border:1px solid var(--line);border-radius:var(--radius,2px);padding:14px 16px;display:grid;gap:8px;min-width:0}',
      '.dc-card-top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}',
      '.dc-badge{display:inline-flex;align-items:center;padding:3px 9px;border-radius:var(--radius,2px);background:color-mix(in srgb,var(--olive) 14%,transparent);color:var(--olive);font-size:.78rem;font-weight:600}',
      '.dc-where{font-size:.82rem;color:var(--terracotta-strong,var(--terracotta));font-weight:500;overflow-wrap:anywhere}',
      '.dc-card h3{font-family:var(--serif,var(--font-serif));font-size:1.3rem;line-height:1.2;color:var(--ink);margin:0}',
      '.dc-steps{margin:0;padding-left:18px;display:grid;gap:4px;font-size:.9rem;line-height:1.45;color:var(--muted)}',
      '.dc-card-foot{display:flex;justify-content:flex-start;padding-top:4px}',
      '.dc-dialog a.dc-cta{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:8px 16px;border-radius:var(--radius,2px);background:var(--terracotta-strong,var(--terracotta));color:var(--stone);font:500 .9rem/1.2 var(--sans,var(--font-sans));text-decoration:none}',
      '.dc-dialog a.dc-cta:hover{background:var(--terracotta-hover,var(--terracotta-dark,var(--terracotta)));color:var(--stone);text-decoration:none}',
      '.dc-empty{padding:18px;background:var(--paper);border:1px dashed var(--line);color:var(--muted);font-size:.94rem;border-radius:var(--radius,2px)}',
      '.dc-foot{padding:12px 18px;background:var(--paper);border-top:1px solid var(--line);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;font-size:.88rem}',
      '.dc-dialog a.dc-guide-link{display:inline-flex;align-items:center;gap:6px;min-height:44px;padding:6px 12px;border:1px solid var(--ink);border-radius:var(--radius,2px);color:var(--ink);font-weight:600;text-decoration:none}',
      '.dc-dialog a.dc-guide-link:hover{background:var(--ink);color:var(--stone);text-decoration:none}',
      '.dc-dialog a.dc-phone{display:inline-flex;align-items:center;min-height:44px;color:var(--muted);text-decoration:underline}',
      '@media (max-width:600px){.dc-bar{padding:12px 14px}.dc-bar-actions{width:100%}.dc-trigger,.dc-link{flex:1 1 160px}}'
    ].join('\n');
    var st = document.createElement('style');
    st.id = 'dc-widget-styles';
    st.textContent = css;
    document.head.appendChild(st);
  }

  var state = { cat: 'tutti', q: '' };
  var dialogEl = null;

  function renderResults(listEl, lang) {
    var copy = COPY[lang];
    var q = state.q.trim().toLowerCase();
    var matches = FLOWS.filter(function (item) {
      if (state.cat !== 'tutti' && item.cat !== state.cat) return false;
      if (!q) return true;
      var hay = [
        item.title[lang],
        item.where[lang],
        item.badge[lang],
        item.steps[lang].join(' '),
        item.url
      ].join(' ').toLowerCase();
      return hay.indexOf(q) !== -1;
    });

    if (!matches.length) {
      var empty = document.createElement('div');
      empty.className = 'dc-empty';
      empty.textContent = copy.empty;
      listEl.replaceChildren(empty);
      return;
    }

    var nodes = matches.map(function (item) {
      var card = document.createElement('article');
      card.className = 'dc-card';

      var top = document.createElement('div');
      top.className = 'dc-card-top';
      var badge = document.createElement('span');
      badge.className = 'dc-badge';
      badge.textContent = item.badge[lang];
      var where = document.createElement('span');
      where.className = 'dc-where';
      where.textContent = copy.navHint + ' ' + item.where[lang];
      top.append(badge, where);

      var h3 = document.createElement('h3');
      h3.textContent = item.title[lang];

      var ol = document.createElement('ol');
      ol.className = 'dc-steps';
      item.steps[lang].forEach(function (stepText) {
        var li = document.createElement('li');
        li.textContent = stepText;
        ol.appendChild(li);
      });

      var foot = document.createElement('div');
      foot.className = 'dc-card-foot';
      var a = document.createElement('a');
      a.className = 'dc-cta';
      a.href = item.url;
      var sp = document.createElement('span');
      sp.textContent = item.cta[lang];
      a.append(sp, svgIcon('arrow'));
      a.addEventListener('click', function () {
        closeDialog();
      });
      foot.appendChild(a);

      card.append(top, h3, ol, foot);
      return card;
    });
    listEl.replaceChildren.apply(listEl, nodes);
  }

  function buildDialog() {
    if (dialogEl) return dialogEl;
    var lang = getLang();
    var copy = COPY[lang];

    var dlg = document.createElement('dialog');
    dlg.id = 'dcDialog';
    dlg.className = 'dc-dialog';
    dlg.setAttribute('aria-labelledby', 'dcTitle');

    var shell = document.createElement('div');
    shell.className = 'dc-shell';

    var head = document.createElement('div');
    head.className = 'dc-head';
    var headCopy = document.createElement('div');
    headCopy.className = 'dc-head-copy';
    var eye = document.createElement('div');
    eye.className = 'dc-eyebrow';
    eye.id = 'dcEyebrow';
    eye.textContent = copy.eyebrow;
    var title = document.createElement('h2');
    title.className = 'dc-title';
    title.id = 'dcTitle';
    title.textContent = copy.title;
    var sub = document.createElement('p');
    sub.className = 'dc-sub';
    sub.id = 'dcSub';
    sub.textContent = copy.sub;
    headCopy.append(eye, title, sub);

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'dc-close';
    closeBtn.id = 'dcClose';
    closeBtn.setAttribute('aria-label', copy.closeLbl);
    closeBtn.appendChild(svgIcon('close'));
    closeBtn.addEventListener('click', closeDialog);
    head.append(headCopy, closeBtn);

    var controls = document.createElement('div');
    controls.className = 'dc-controls';
    var search = document.createElement('input');
    search.type = 'search';
    search.id = 'dcSearch';
    search.className = 'dc-search';
    search.placeholder = copy.searchPh;
    search.setAttribute('aria-label', copy.searchLbl);

    var chipsWrap = document.createElement('div');
    chipsWrap.className = 'dc-chips';
    chipsWrap.id = 'dcChips';
    chipsWrap.setAttribute('role', 'group');

    var body = document.createElement('div');
    body.className = 'dc-body';
    body.id = 'dcBody';

    CATS.forEach(function (c) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'dc-chip';
      b.setAttribute('data-dc-cat', c.id);
      b.setAttribute('aria-pressed', String(c.id === state.cat));
      b.textContent = c[lang];
      b.addEventListener('click', function () {
        state.cat = c.id;
        chipsWrap.querySelectorAll('.dc-chip').forEach(function (btn) {
          btn.setAttribute('aria-pressed', String(btn.getAttribute('data-dc-cat') === state.cat));
        });
        renderResults(body, getLang());
      });
      chipsWrap.appendChild(b);
    });

    search.addEventListener('input', function () {
      state.q = search.value || '';
      renderResults(body, getLang());
    });

    controls.append(search, chipsWrap);

    var foot = document.createElement('div');
    foot.className = 'dc-foot';
    var guideA = document.createElement('a');
    guideA.className = 'dc-guide-link';
    guideA.id = 'dcGuideLink';
    guideA.href = '/guida';
    var gSpan = document.createElement('span');
    gSpan.textContent = copy.fullGuide;
    guideA.append(gSpan, svgIcon('arrow'));
    var telA = document.createElement('a');
    telA.className = 'dc-phone';
    telA.href = 'tel:+393510380392';
    telA.textContent = '+39 351 038 0392';
    foot.append(guideA, telA);

    shell.append(head, controls, body, foot);
    dlg.appendChild(shell);

    dlg.addEventListener('click', function (e) {
      if (e.target === dlg) closeDialog();
    });
    dlg.addEventListener('cancel', function (e) {
      e.preventDefault();
      closeDialog();
    });

    document.body.appendChild(dlg);
    dialogEl = dlg;
    renderResults(body, lang);
    return dlg;
  }

  function syncDialogLang() {
    if (!dialogEl) return;
    var lang = getLang();
    var copy = COPY[lang];
    document.getElementById('dcEyebrow').textContent = copy.eyebrow;
    document.getElementById('dcTitle').textContent = copy.title;
    document.getElementById('dcSub').textContent = copy.sub;
    document.getElementById('dcClose').setAttribute('aria-label', copy.closeLbl);
    var search = document.getElementById('dcSearch');
    search.placeholder = copy.searchPh;
    search.setAttribute('aria-label', copy.searchLbl);
    document.querySelectorAll('#dcChips .dc-chip').forEach(function (btn) {
      var id = btn.getAttribute('data-dc-cat');
      var catObj = CATS.find(function (c) { return c.id === id; });
      if (catObj) btn.textContent = catObj[lang];
    });
    var gl = document.getElementById('dcGuideLink');
    if (gl && gl.firstChild) gl.firstChild.textContent = copy.fullGuide;
    renderResults(document.getElementById('dcBody'), lang);
  }

  function closeMenusBeforeOpen() {
    document.body.classList.remove('menu-open');
    document.body.style.overflowY = '';
    var mnav = document.getElementById('mnav');
    if (mnav) mnav.setAttribute('aria-hidden', 'true');
    document.querySelectorAll('.burger, #menu-toggle').forEach(function (b) {
      b.setAttribute('aria-expanded', 'false');
    });
    document.querySelectorAll('.mobile-drawer.is-open').forEach(function (d) {
      d.classList.remove('is-open');
      d.setAttribute('aria-hidden', 'true');
    });
  }

  function openDialog() {
    closeMenusBeforeOpen();
    var dlg = buildDialog();
    syncDialogLang();
    if (typeof dlg.showModal === 'function' && !dlg.open) {
      dlg.showModal();
    } else {
      dlg.setAttribute('open', '');
    }
    var body = document.getElementById('dcBody');
    if (body) body.scrollTop = 0;
  }

  function closeDialog() {
    if (!dialogEl) return;
    if (typeof dialogEl.close === 'function' && dialogEl.open) {
      dialogEl.close();
    } else {
      dialogEl.removeAttribute('open');
    }
  }

  function injectFooterBar() {
    var footer = document.querySelector('footer');
    if (!footer || footer.querySelector('.dc-bar')) return;
    var lang = getLang();
    var copy = COPY[lang];

    var bar = document.createElement('div');
    bar.className = 'dc-bar no-print';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', copy.barLabel);

    var txt = document.createElement('div');
    txt.className = 'dc-bar-txt';
    var k = document.createElement('span');
    k.className = 'dc-bar-k';
    k.textContent = copy.barLabel;
    var t = document.createElement('strong');
    t.className = 'dc-bar-title';
    t.textContent = lang === 'en' ? 'Need help finding the right section?' : 'Cerchi una sezione o un pulsante specifico?';
    txt.append(k, t);

    var actions = document.createElement('div');
    actions.className = 'dc-bar-actions';

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dc-trigger';
    btn.setAttribute('data-dove-clicco', 'true');
    var bSp = document.createElement('span');
    bSp.textContent = copy.barBtn;
    btn.append(svgIcon('compass'), bSp);

    var link = document.createElement('a');
    link.className = 'dc-link';
    link.href = '/guida';
    var lSp = document.createElement('span');
    lSp.textContent = copy.barGuide;
    link.append(lSp, svgIcon('arrow'));

    actions.append(btn, link);
    bar.append(txt, actions);

    var wrap = footer.querySelector('.wrap, .container');
    if (wrap && wrap.parentNode === footer) {
      var holder = document.createElement('div');
      holder.className = wrap.className;
      holder.appendChild(bar);
      footer.insertBefore(holder, wrap);
    } else {
      footer.insertBefore(bar, footer.firstChild);
    }
  }

  function syncBarLang() {
    var bar = document.querySelector('.dc-bar');
    if (!bar) return;
    var lang = getLang();
    var copy = COPY[lang];
    bar.setAttribute('aria-label', copy.barLabel);
    var k = bar.querySelector('.dc-bar-k');
    if (k) k.textContent = copy.barLabel;
    var t = bar.querySelector('.dc-bar-title');
    if (t) t.textContent = lang === 'en' ? 'Need help finding the right section?' : 'Cerchi una sezione o un pulsante specifico?';
    var btnSp = bar.querySelector('.dc-trigger span');
    if (btnSp) btnSp.textContent = copy.barBtn;
    var lnkSp = bar.querySelector('.dc-link span');
    if (lnkSp) lnkSp.textContent = copy.barGuide;
    var lnk = bar.querySelector('.dc-link');
    if (lnk) lnk.href = lang === 'en' ? '/guida?lang=en' : '/guida';
  }

  function init() {
    injectStyles();
    injectFooterBar();
    syncBarLang();
    if (typeof MutationObserver === 'function') {
      new MutationObserver(function () {
        syncBarLang();
        syncDialogLang();
      }).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
    }
    document.addEventListener('click', function (e) {
      var trg = e.target && e.target.closest ? e.target.closest('[data-dove-clicco]') : null;
      if (!trg) return;
      e.preventDefault();
      openDialog();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
