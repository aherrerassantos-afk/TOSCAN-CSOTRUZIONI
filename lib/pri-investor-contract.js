'use strict';

/**
 * Contratto di Investimento Toscan Costruzioni · BLUEARROYO S.R.L.
 * - Obbligatorio al 1° investimento (server-side fail-closed 400 CONTRACT_REQUIRED).
 * - Calcolo impronta crittografica SHA-256 e generazione copia PDF valida (%PDF-1.4) in pure Node.
 * - Regola Zero: solo dati societari verificati BLUEARROYO S.R.L. e progetto ufficiale Villa Greve in Chianti.
 */

const crypto = require('crypto');

const CONTRACT_VERSION = 'TOSCAN-INV-2026-v1';
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

const BLUEARROYO_CORPORATE_DATA = Object.freeze({
  ragioneSociale: 'BLUEARROYO S.R.L.',
  brand: 'Toscan Costruzioni',
  sedeLegale: 'Via Matteo Palmieri 20/R, 50122 Firenze (FI)',
  partitaIva: '07480210488',
  codiceFiscale: '07480210488',
  rea: 'FI-706161',
  pec: 'bluearroyosrl@pec.it',
  sdi: 'M5UXCR1',
  email: 'info@bluearroyo.it'
});

function cleanContractScalar(val, maxLen = 160) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\r\n\t\u0000-\u001F\u007F<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function validateContractAcceptanceInput(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'INVALID_PAYLOAD', error: 'Formato accettazione contratto non valido.' };
  }
  const accepted = input.accepted === true;
  if (!accepted) {
    return {
      ok: false,
      code: 'CONTRACT_REQUIRED',
      error: 'Devi leggere e spuntare l’accettazione del Contratto di Investimento BLUEARROYO S.R.L. prima di procedere.'
    };
  }
  const fullName = cleanContractScalar(input.fullName || input.acceptedByName || '', 120);
  if (fullName.length < 2) {
    return {
      ok: false,
      code: 'INVALID_SIGNER_NAME',
      error: 'Inserisci Nome e Cognome completi dell’investitore per sottoscrivere il contratto.'
    };
  }
  const email = cleanContractScalar(input.email || input.acceptedByEmail || '', 160).toLowerCase();
  if (!email || !EMAIL_RE.test(email)) {
    return {
      ok: false,
      code: 'INVALID_SIGNER_EMAIL',
      error: 'Inserisci un indirizzo email valido per ricevere la copia PDF del contratto.'
    };
  }
  return {
    ok: true,
    accepted: true,
    acceptedByName: fullName,
    acceptedByEmail: email
  };
}

function getContractClausesSummary() {
  return [
    {
      title: '1. Parti e Dati Societari Verificati',
      text: `${BLUEARROYO_CORPORATE_DATA.ragioneSociale} (operante tramite marchio ${BLUEARROYO_CORPORATE_DATA.brand}), con sede legale in ${BLUEARROYO_CORPORATE_DATA.sedeLegale}, P.IVA / C.F. ${BLUEARROYO_CORPORATE_DATA.partitaIva}, REA ${BLUEARROYO_CORPORATE_DATA.rea}, PEC ${BLUEARROYO_CORPORATE_DATA.pec}, Codice Destinatario SDI ${BLUEARROYO_CORPORATE_DATA.sdi}, email ${BLUEARROYO_CORPORATE_DATA.email}.`
    },
    {
      title: '2. Oggetto: Box Investimento (+12 mesi) sul Progetto Ufficiale',
      text: 'Ogni versamento effettuato tramite canale digitale tracciabile (Apple Pay, Google Pay, Link, Carta, SEPA o Bonifico bancario) genera una singola Box Investimento nominativa con ciclo di durata pari a +12 mesi solari dalla data di registrazione del versamento, destinata esclusivamente all’operazione immobiliare ufficiale Toscan Costruzioni: Villa Greve in Chianti.'
    },
    {
      title: '3. Rendimento Annuo Atteso (15% – 20% ROI) e Avviso di Rischio',
      text: 'La fascia di rendimento annuo indicativa delle operazioni è compresa tra il 15% e il 20% ROI annuale. Tale fascia non costituisce promessa né garanzia di rendimento fisso (art. 11 TUB e art. 2468 c.c.): l’operazione resta soggetta ai tempi autorizzativi, di cantiere e alle condizioni di mercato.'
    },
    {
      title: '4. Libera Scelta alla Scadenza (+12 mesi): Reinvestimento o Incasso 100%',
      text: 'Alla riapertura della Box al termine del ciclo di 12 mesi, l’investitore esercita liberamente in Area Riservata la scelta tra: (a) Reinvestimento nell’operazione ufficiale aperta (Villa Greve in Chianti) avviando un nuovo ciclo +12 mesi; oppure (b) Incasso integrale del 100% del capitale della Box maggiorato degli interessi maturati tramite bonifico bancario tracciabile sul conto corrente intestato all’investitore.'
    },
    {
      title: '5. Tracciabilità, Antiriciclaggio e Approvazione Specifica (Artt. 1341–1342 c.c.)',
      text: 'L’investitore dichiara di operare per conto proprio con fondi di provenienza lecita e strumenti tracciabili a sé intestati (D.Lgs. 231/2007). Con la sottoscrizione telematica, l’investitore approva specificamente tutte le clausole del presente contratto ai sensi degli artt. 1341 e 1342 c.c. e acconsente al trattamento dei dati ai sensi del Regolamento (UE) 2016/679 (GDPR).'
    }
  ];
}

function buildCanonicalContractText({
  clientCode,
  acceptedByName,
  acceptedByEmail,
  acceptedAtIso,
  acceptedIp
}) {
  const clauses = getContractClausesSummary();
  const lines = [
    'CONTRATTO DI INVESTIMENTO — BLUEARROYO S.R.L. (TOSCAN COSTRUZIONI)',
    `Versione: ${CONTRACT_VERSION}`,
    `Promotore: ${BLUEARROYO_CORPORATE_DATA.ragioneSociale} — ${BLUEARROYO_CORPORATE_DATA.sedeLegale}`,
    `P.IVA / C.F.: ${BLUEARROYO_CORPORATE_DATA.partitaIva} · REA: ${BLUEARROYO_CORPORATE_DATA.rea} · PEC: ${BLUEARROYO_CORPORATE_DATA.pec} · SDI: ${BLUEARROYO_CORPORATE_DATA.sdi} · Email: ${BLUEARROYO_CORPORATE_DATA.email}`,
    '---',
    `Codice Investitore: ${clientCode || '-'}`,
    `Nome e Cognome Investitore: ${acceptedByName || '-'}`,
    `Email Investitore: ${acceptedByEmail || '-'}`,
    `Data e Ora Accettazione (UTC): ${acceptedAtIso || '-'}`,
    `IP Richiesta: ${acceptedIp || 'unknown'}`,
    '---'
  ];
  for (const c of clauses) {
    lines.push(c.title);
    lines.push(c.text);
  }
  lines.push('---');
  lines.push('Dichiarazione sottoscritta: "Ho letto e accetto il Contratto di Investimento di BLUEARROYO S.R.L."');
  return lines.join('\n');
}

function computeContractSha256(contractText) {
  return crypto.createHash('sha256').update(String(contractText || ''), 'utf8').digest('hex');
}

const WINANSI_MAP = new Map([
  ['€', 0x80],
  ['–', 0x96],
  ['—', 0x97],
  ['‘', 0x91],
  ['’', 0x92],
  ['“', 0x93],
  ['”', 0x94],
  ['•', 0x95]
]);

const NON_WINANSI_TRANSLIT = new Map([
  ['ł', 'l'], ['Ł', 'L'], ['đ', 'd'], ['Đ', 'D'], ['ø', 'o'], ['Ø', 'O'], ['ß', 'ss']
]);

function encodeWinAnsiPdfLiteral(str) {
  let out = '';
  for (const ch of String(str || '').normalize('NFC')) {
    const code = ch.charCodeAt(0);
    if (ch === '\\') {
      out += '\\\\';
    } else if (ch === '(') {
      out += '\\(';
    } else if (ch === ')') {
      out += '\\)';
    } else if (WINANSI_MAP.has(ch)) {
      out += '\\' + WINANSI_MAP.get(ch).toString(8).padStart(3, '0');
    } else if (code >= 0x20 && code <= 0x7e) {
      out += ch;
    } else if (code >= 0xa0 && code <= 0xff) {
      out += '\\' + code.toString(8).padStart(3, '0');
    } else if (NON_WINANSI_TRANSLIT.has(ch)) {
      out += NON_WINANSI_TRANSLIT.get(ch);
    } else {
      const asciiFallback = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
      if (asciiFallback && /^[\x20-\x7e]+$/.test(asciiFallback)) {
        out += asciiFallback.replace(/[\\()]/g, '\\$&');
      } else {
        out += ' ';
      }
    }
  }
  return out;
}

function wrapPdfLine(text, maxChars = 88) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length === 0) return [''];
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      if (w.length <= maxChars) cur = w;
      else {
        for (let i = 0; i < w.length; i += maxChars) lines.push(w.slice(i, i + maxChars));
      }
    } else if (cur.length + 1 + w.length <= maxChars) {
      cur += ' ' + w;
    } else {
      lines.push(cur);
      if (w.length <= maxChars) cur = w;
      else {
        cur = '';
        for (let i = 0; i < w.length; i += maxChars) lines.push(w.slice(i, i + maxChars));
      }
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

/**
 * Genera un buffer PDF (%PDF-1.4) valido in pure Node.js con encoding WinAnsi e tabella xref esatta.
 */
function buildSignedContractPdfBuffer(contractRecord = {}) {
  const rec = contractRecord || {};
  const acceptedStr = rec.acceptedAt
    ? String(rec.acceptedAt).slice(0, 19).replace('T', ' ') + ' UTC'
    : '-';

  const entries = [
    { kind: 'h1', text: 'BLUEARROYO S.R.L. - TOSCAN COSTRUZIONI' },
    { kind: 'h2', text: 'CONTRATTO DI INVESTIMENTO - COPIA FIRMATA E ARCHIVIATA' },
    { kind: 'meta', text: `Versione: ${rec.contractVersion || CONTRACT_VERSION} | Codice Investitore: ${rec.clientCode || '-'}` },
    { kind: 'space' },
    { kind: 'sec', text: 'DATI DELL’INVESTITORE E PROVA DI ACCETTAZIONE' },
    { kind: 'p', text: `Sottoscrittore (Nome e Cognome): ${rec.acceptedByName || '-'}` },
    { kind: 'p', text: `Email Investitore: ${rec.acceptedByEmail || '-'}` },
    { kind: 'p', text: `Data e ora accettazione: ${acceptedStr}` },
    { kind: 'p', text: `Indirizzo IP registrato: ${rec.acceptedIp || 'unknown'}` },
    { kind: 'p', text: `Impronta crittografica SHA-256: ${rec.contractHash || '-'}` },
    { kind: 'space' }
  ];

  for (const clause of getContractClausesSummary()) {
    entries.push({ kind: 'sec', text: clause.title });
    entries.push({ kind: 'p', text: clause.text });
    entries.push({ kind: 'space' });
  }

  entries.push({ kind: 'sec', text: 'DICHIARAZIONE DI ACCETTAZIONE DIGITALE' });
  entries.push({ kind: 'p', text: 'Conferma esplicita registrata: "Ho letto e accetto il Contratto di Investimento di BLUEARROYO S.R.L."' });

  const drawRows = [];
  for (const item of entries) {
    if (item.kind === 'space') {
      drawRows.push({ font: 'F1', size: 8, text: '', leading: 9 });
    } else if (item.kind === 'h1') {
      for (const line of wrapPdfLine(item.text, 64)) drawRows.push({ font: 'F2', size: 13, text: line, leading: 18 });
    } else if (item.kind === 'h2') {
      for (const line of wrapPdfLine(item.text, 74)) drawRows.push({ font: 'F2', size: 10.5, text: line, leading: 15 });
    } else if (item.kind === 'sec') {
      for (const line of wrapPdfLine(item.text, 82)) drawRows.push({ font: 'F2', size: 10, text: line, leading: 14 });
    } else if (item.kind === 'meta') {
      for (const line of wrapPdfLine(item.text, 92)) drawRows.push({ font: 'F1', size: 9, text: line, leading: 13 });
    } else {
      for (const line of wrapPdfLine(item.text, 90)) drawRows.push({ font: 'F1', size: 9.5, text: line, leading: 13 });
    }
  }

  const pages = [];
  let current = [];
  let y = 785;
  for (const row of drawRows) {
    if (y - row.leading < 54) {
      pages.push(current);
      current = [];
      y = 785;
    }
    if (row.text) current.push({ ...row, y });
    y -= row.leading;
  }
  if (current.length > 0 || pages.length === 0) pages.push(current);

  const objects = [];
  const addObj = (bodyStr) => {
    objects.push(bodyStr);
    return objects.length;
  };

  const catalogObjId = addObj('');
  const pagesObjId = addObj('');
  const fontRegularId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const fontBoldId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

  const pageIds = [];
  for (let idx = 0; idx < pages.length; idx++) {
    const ops = ['BT'];
    for (const row of pages[idx]) {
      ops.push(`/${row.font} ${row.size} Tf`);
      ops.push(`1 0 0 1 48 ${row.y.toFixed(1)} Tm`);
      ops.push(`(${encodeWinAnsiPdfLiteral(row.text)}) Tj`);
    }
    ops.push('/F1 8 Tf');
    ops.push('1 0 0 1 48 30 Tm');
    ops.push(`(${encodeWinAnsiPdfLiteral(`BLUEARROYO S.R.L. · Pagina ${idx + 1} di ${pages.length} · ${rec.clientCode || '-'}`)}) Tj`);
    ops.push('ET');
    const streamStr = ops.join('\n');
    const streamBytes = Buffer.byteLength(streamStr, 'latin1');
    const contentId = addObj(`<< /Length ${streamBytes} >>\nstream\n${streamStr}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesObjId} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[catalogObjId - 1] = `<< /Type /Catalog /Pages ${pagesObjId} 0 R >>`;
  objects[pagesObjId - 1] = `<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] >>`;

  const chunks = ['%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'];
  const offsets = [0];
  let byteOffset = Buffer.byteLength(chunks[0], 'latin1');

  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteOffset);
    const objStr = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(objStr);
    byteOffset += Buffer.byteLength(objStr, 'latin1');
  }

  const xrefStart = byteOffset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i < offsets.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root ${catalogObjId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(xrefLines.join(''), trailer);

  return Buffer.from(chunks.join(''), 'latin1');
}

module.exports = {
  CONTRACT_VERSION,
  BLUEARROYO_CORPORATE_DATA,
  cleanContractScalar,
  validateContractAcceptanceInput,
  getContractClausesSummary,
  buildCanonicalContractText,
  computeContractSha256,
  buildSignedContractPdfBuffer
};
