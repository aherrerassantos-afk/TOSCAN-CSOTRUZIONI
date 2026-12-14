'use strict';

/**
 * Catalogo ufficiale esclusivo dei 3 progetti veridici Toscan Costruzioni
 * estratti dai 3 PDF ufficiali (Regola Zero):
 *  1) chianti (1) 2.pdf           -> Villa Greve in Chianti
 *  2) Via della Billona, Lucca.pdf -> Via della Billona (Lucca)
 *  3) HOTEL BOUTIQUE 2.pdf       -> Hotel Boutique Firenze
 *
 * Rendimento dichiarato per ogni operazione: 15% – 20% ROI annuale.
 */

const ROI_MIN_PCT = 15;
const ROI_MAX_PCT = 20;
const ROI_DEFAULT_PCT = 15;
const ROI_RANGE_LABEL = '15% – 20% ROI annuale';

const VERIFIED_PROJECTS = Object.freeze([
  Object.freeze({
    projectId: 'villa-greve-chianti',
    slug: 'chianti',
    name: 'Villa Greve in Chianti',
    location: 'Greve in Chianti (Chianti)',
    typology: 'Tenuta Rurale · Hotel, Suite & Serviced Apartments',
    summaryIt:
      'Trasformazione di una tenuta rurale storica immersa nel paesaggio del Chianti in destinazione ricettiva boutique con camere d’hotel, suite e serviced apartments, preservando l’identità della villa esistente, con ristorante, spa, jacuzzi, piscina, scuderia ed esperienza winery.',
    summaryEn:
      'Transformation of a historic rural estate in the Chianti landscape into a boutique hospitality destination featuring hotel rooms, suites, and serviced apartments while preserving the historic villa, complete with restaurant, spa, jacuzzi, pool, horse stables, and winery experience.',
    roiMinPct: ROI_MIN_PCT,
    roiMaxPct: ROI_MAX_PCT,
    roiDefaultPct: ROI_DEFAULT_PCT,
    roiLabel: ROI_RANGE_LABEL,
    sourcePdf: 'chianti (1) 2.pdf',
    dossierUrl: '/dossier/villa-greve-in-chianti.pdf',
    dossierDownloadName: 'Villa-Greve-in-Chianti-Dossier-Toscan-Costruzioni.pdf'
  }),
  Object.freeze({
    projectId: 'via-della-billona-lucca',
    slug: 'billona',
    name: 'Via della Billona',
    location: 'Via della Billona, Lucca',
    typology: 'Tenuta Rurale · 8–9 Appartamenti Indipendenti (Short-Term)',
    summaryIt:
      'Complesso rurale storico su oltre 860 m² a circa 4 km dal centro storico di Lucca, con corte interna e oltre 3 ettari di terreno agricolo e uliveti. Recupero conservativo in 8–9 appartamenti indipendenti per ospitalità short-term con spazi comuni, pietra a vista, travi in legno e cotto.',
    summaryEn:
      'Historic rural estate totaling over 860 m² approximately 4 km from Lucca’s historic center, featuring a courtyard and over 3 hectares of agricultural land with olive groves. Conservative restoration into 8–9 independent hospitality apartments with shared amenities, preserving exposed stone, timber beams, and terracotta.',
    roiMinPct: ROI_MIN_PCT,
    roiMaxPct: ROI_MAX_PCT,
    roiDefaultPct: ROI_DEFAULT_PCT,
    roiLabel: ROI_RANGE_LABEL,
    sourcePdf: 'Via della Billona, Lucca.pdf',
    dossierUrl: '/dossier/via-della-billona-lucca.pdf',
    dossierDownloadName: 'Via-della-Billona-Lucca-Dossier-Toscan-Costruzioni.pdf'
  }),
  Object.freeze({
    projectId: 'hotel-boutique-firenze',
    slug: 'hotel-boutique-firenze',
    name: 'Hotel Boutique Firenze',
    location: 'Firenze',
    typology: 'Boutique Hotel',
    summaryIt:
      'Riqualificazione di un edificio esistente a Firenze in boutique hotel intimo e raffinato in cui dimensione privata e collettiva convivono armoniosamente: camere con bagno privato, cucina e sala da pranzo condivisa e terrazza aperta sul paesaggio.',
    summaryEn:
      'Conversion of an existing building in Florence into an intimate, refined boutique hotel where private comfort and shared living coexist harmoniously: en-suite rooms, shared kitchen and dining lounge, and an outdoor terrace.',
    roiMinPct: ROI_MIN_PCT,
    roiMaxPct: ROI_MAX_PCT,
    roiDefaultPct: ROI_DEFAULT_PCT,
    roiLabel: ROI_RANGE_LABEL,
    sourcePdf: 'HOTEL BOUTIQUE 2.pdf',
    dossierUrl: '/dossier/hotel-boutique-firenze.pdf',
    dossierDownloadName: 'Hotel-Boutique-Firenze-Dossier-Toscan-Costruzioni.pdf'
  })
]);

const PROJECT_BY_ID = new Map(VERIFIED_PROJECTS.map(p => [p.projectId, p]));

const IBAN_LENGTH_BY_COUNTRY = Object.freeze({
  IT: 27,
  SM: 27,
  DE: 22,
  FR: 27,
  ES: 24,
  PT: 25,
  CH: 21,
  AT: 20,
  BE: 16,
  NL: 18,
  LU: 20,
  GB: 22,
  IE: 22,
  LT: 20,
  EE: 20,
  LV: 21,
  MT: 31,
  CY: 28,
  GR: 27,
  PL: 28,
  SE: 24,
  DK: 18,
  NO: 15,
  FI: 18
});

function getVerifiedProjects() {
  return VERIFIED_PROJECTS.map(p => Object.assign({}, p));
}

function getVerifiedProjectById(projectId) {
  if (typeof projectId !== 'string') return null;
  const key = projectId.trim().toLowerCase();
  return PROJECT_BY_ID.get(key) || null;
}

function resolveVerifiedProject(projectIdRaw, projectNameRaw = '') {
  const exact = getVerifiedProjectById(projectIdRaw);
  if (exact) return exact;

  const combined = `${String(projectIdRaw || '')} ${String(projectNameRaw || '')}`.toLowerCase();
  if (!combined.trim()) return null;

  if (combined.includes('billona') || combined.includes('lucca')) {
    return PROJECT_BY_ID.get('via-della-billona-lucca');
  }
  if (combined.includes('chianti') || combined.includes('greve')) {
    return PROJECT_BY_ID.get('villa-greve-chianti');
  }
  if (combined.includes('hotel') || combined.includes('boutique') || combined.includes('firenze')) {
    return PROJECT_BY_ID.get('hotel-boutique-firenze');
  }
  return null;
}

function resolveVerifiedProjectOrDefault(projectIdRaw, projectNameRaw = '') {
  const matched = resolveVerifiedProject(projectIdRaw, projectNameRaw);
  if (matched) return matched;
  const cleanPid = typeof projectIdRaw === 'string'
    ? projectIdRaw.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 80)
    : '';
  const cleanPname = typeof projectNameRaw === 'string'
    ? projectNameRaw.trim().replace(/[<>]/g, '').slice(0, 120)
    : '';
  return {
    projectId: cleanPid || 'non-specificato',
    name: cleanPname || 'Progetto non specificato',
    location: 'Località non specificata',
    typology: 'Tipologia non specificata',
    sourcePdf: 'Documento non associato',
    roiMinPct: ROI_MIN_PCT,
    roiMaxPct: ROI_MAX_PCT,
    roiLabel: ROI_RANGE_LABEL,
    summary: ''
  };
}

function normalizeRoiPercent(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return ROI_DEFAULT_PCT;
  const clamped = Math.min(ROI_MAX_PCT, Math.max(ROI_MIN_PCT, n));
  return Math.round(clamped * 100) / 100;
}

/**
 * Calcola esattamente +12 mesi in UTC rispetto a `closedAtIso`
 * (es. 13 gennaio 2026 -> 13 gennaio 2027; 29 febbraio 2024 -> 28 febbraio 2025).
 */
function addTwelveMonthsIso(closedAtIso) {
  if (typeof closedAtIso !== 'string' || !closedAtIso.trim()) {
    throw new Error('Data closedAt non valida per calcolo +12 mesi');
  }
  const ts = Date.parse(closedAtIso);
  if (!Number.isFinite(ts)) {
    throw new Error('Data closedAt non valida per calcolo +12 mesi');
  }
  const d = new Date(ts);
  const year = d.getUTCFullYear() + 1;
  const month = d.getUTCMonth();
  const day = d.getUTCDate();
  const daysInTargetMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, daysInTargetMonth);

  return new Date(Date.UTC(
    year,
    month,
    clampedDay,
    d.getUTCHours(),
    d.getUTCMinutes(),
    d.getUTCSeconds(),
    d.getUTCMilliseconds()
  )).toISOString();
}

/**
 * Calcola interessi e totale da liquidare (100% capitale Box + interessi maturati).
 */
function computeBoxPayout(capitalCents, roiAnnualPercent) {
  const cap = Number.isFinite(Number(capitalCents)) && Number(capitalCents) > 0
    ? Math.round(Number(capitalCents))
    : 0;
  const roi = normalizeRoiPercent(roiAnnualPercent);
  const interestCents = Math.round((cap * roi) / 100);
  const minInterestCents = Math.round((cap * ROI_MIN_PCT) / 100);
  const maxInterestCents = Math.round((cap * ROI_MAX_PCT) / 100);
  return {
    capitalCents: cap,
    roiAnnualPercent: roi,
    interestCents,
    totalPayoutCents: cap + interestCents,
    minInterestCents,
    maxInterestCents,
    minTotalPayoutCents: cap + minInterestCents,
    maxTotalPayoutCents: cap + maxInterestCents
  };
}

/**
 * Validazione formale IBAN con controllo lunghezza paese e checksum ISO 7064 MOD-97.
 */
function validateIban(rawIban) {
  if (typeof rawIban !== 'string') {
    return { ok: false, error: 'IBAN mancante', iban: '' };
  }
  const cleaned = rawIban.replace(/[\s-]+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(cleaned)) {
    return { ok: false, error: 'Formato IBAN non valido', iban: '' };
  }
  const country = cleaned.slice(0, 2);
  const expectedLen = IBAN_LENGTH_BY_COUNTRY[country];
  if (expectedLen && cleaned.length !== expectedLen) {
    return {
      ok: false,
      error: `Lunghezza IBAN ${country} non valida (attesi ${expectedLen} caratteri)`,
      iban: ''
    };
  }
  const rearranged = cleaned.slice(4) + cleaned.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const code = rearranged.charCodeAt(i);
    const digits = (code >= 65 && code <= 90)
      ? String(code - 55)
      : rearranged[i];
    for (let j = 0; j < digits.length; j++) {
      remainder = (remainder * 10 + Number(digits[j])) % 97;
    }
  }
  if (remainder !== 1) {
    return { ok: false, error: 'Checksum IBAN (MOD-97) non valido', iban: '' };
  }
  return { ok: true, iban: cleaned, country };
}

function maskIban(rawIban) {
  const cleaned = typeof rawIban === 'string'
    ? rawIban.replace(/[\s-]+/g, '').toUpperCase()
    : '';
  if (cleaned.length < 8) return '****';
  return `${cleaned.slice(0, 4)} **** **** ${cleaned.slice(-4)}`;
}

/**
 * Calcola stato raccolta e flag SOLD OUT per ciascuno dei 3 progetti ufficiali.
 * Default illimitato: fundingCapEur = null, manualSoldOut = false.
 */
function computeProjectFundingStates(allBoxes = [], projectConfigs = {}) {
  const raisedCentsByProject = new Map();
  for (const p of VERIFIED_PROJECTS) {
    raisedCentsByProject.set(p.projectId, 0);
  }

  for (const box of allBoxes || []) {
    if (!box || typeof box !== 'object') continue;
    // Le box REINVESTED trasferiscono il capitale nella box figlia (evita doppio conteggio sullo stesso versamento)
    if (box.status === 'REINVESTED') continue;
    const cap = Number(box.capitalCents || 0);
    if (!Number.isFinite(cap) || cap <= 0) continue;
    const matched = resolveVerifiedProject(box.projectId, box.projectName);
    if (!matched) continue;
    raisedCentsByProject.set(
      matched.projectId,
      (raisedCentsByProject.get(matched.projectId) || 0) + Math.round(cap)
    );
  }

  const cfgMap = (projectConfigs && typeof projectConfigs === 'object') ? projectConfigs : {};

  return VERIFIED_PROJECTS.map((proj) => {
    const cfg = (cfgMap[proj.projectId] && typeof cfgMap[proj.projectId] === 'object')
      ? cfgMap[proj.projectId]
      : {};
    const rawCap = cfg.fundingCapEur;
    const fundingCapEur = (rawCap !== null && rawCap !== undefined && rawCap !== '' && Number.isFinite(Number(rawCap)) && Number(rawCap) > 0)
      ? Math.round(Number(rawCap) * 100) / 100
      : null;
    const manualSoldOut = Boolean(cfg.manualSoldOut);
    const raisedCents = raisedCentsByProject.get(proj.projectId) || 0;
    const raisedEur = Math.round((raisedCents / 100) * 100) / 100;
    const capReached = Boolean(fundingCapEur !== null && fundingCapEur > 0 && raisedEur >= fundingCapEur);
    const isSoldOut = Boolean(manualSoldOut || capReached);

    return Object.assign({}, proj, {
      raisedCents,
      raisedEur,
      fundingCapEur,
      manualSoldOut,
      capReached,
      isSoldOut,
      updatedAt: cfg.updatedAt || null
    });
  });
}

module.exports = {
  ROI_MIN_PCT,
  ROI_MAX_PCT,
  ROI_DEFAULT_PCT,
  ROI_RANGE_LABEL,
  VERIFIED_PROJECTS,
  getVerifiedProjects,
  getVerifiedProjectById,
  resolveVerifiedProject,
  resolveVerifiedProjectOrDefault,
  normalizeRoiPercent,
  addTwelveMonthsIso,
  computeBoxPayout,
  validateIban,
  maskIban,
  computeProjectFundingStates
};
