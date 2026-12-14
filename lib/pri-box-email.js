'use strict';

const {
  ROI_RANGE_LABEL,
  computeBoxPayout
} = require('./pri-projects');

const ADMIN_PAYOUT_EMAIL = 'admin@bluearroyo.it';
const INFO_OFFICE_EMAIL = 'info@bluearroyo.it';
const RESEND_API_URL = 'https://api.resend.com/emails';
const EMAIL_TIMEOUT_MS = 8000;

function cleanEmailHeaderScalar(val, maxLen = 220) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\r\n\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function cleanEmailRecipientList(val) {
  if (Array.isArray(val)) {
    return val.map(v => cleanEmailHeaderScalar(String(v || ''), 160)).filter(Boolean);
  }
  if (typeof val === 'string') {
    const cleaned = cleanEmailHeaderScalar(val, 160);
    return cleaned ? cleaned : '';
  }
  return val;
}

async function dispatchResendEmail({
  to,
  bcc,
  replyTo,
  subject,
  text,
  html,
  attachments
}, deps = {}, failureMsg = 'Invio email non riuscito') {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const apiKey = (env.RESEND_API_KEY || '').trim();
  const fromEmail = cleanEmailHeaderScalar((env.EMAIL_FROM || 'Toscan Costruzioni <noreply@bluearroyo.it>').trim(), 180);

  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      code: 'EMAIL_NOT_CONFIGURED',
      error: 'Servizio invio email non configurato (RESEND_API_KEY assente)'
    };
  }
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      status: 503,
      code: 'EMAIL_TRANSPORT_UNAVAILABLE',
      error: 'Trasporto HTTP per invio email non disponibile'
    };
  }

  const reqPayload = {
    from: fromEmail,
    to: cleanEmailRecipientList(to),
    subject: cleanEmailHeaderScalar(String(subject || ''), 240),
    text,
    html
  };
  const cleanBcc = cleanEmailRecipientList(bcc);
  if (Array.isArray(cleanBcc) && cleanBcc.length > 0) reqPayload.bcc = cleanBcc;
  const cleanReplyTo = cleanEmailHeaderScalar(String(replyTo || ''), 160);
  if (cleanReplyTo) reqPayload.reply_to = cleanReplyTo;
  if (Array.isArray(attachments) && attachments.length > 0) reqPayload.attachments = attachments;

  let res;
  try {
    res = await fetchImpl(RESEND_API_URL, {
      method: 'POST',
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(reqPayload)
    });
  } catch (err) {
    console.error('[pri-box-email] Errore rete Resend:', err && err.message);
    return {
      ok: false,
      status: 502,
      code: 'EMAIL_DELIVERY_FAILED',
      error: failureMsg
    };
  }

  if (!res || !res.ok) {
    const errText = res && typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    console.error('[pri-box-email] Resend risposta non ok:', res && res.status, errText.slice(0, 200));
    return {
      ok: false,
      status: 502,
      code: 'EMAIL_DELIVERY_FAILED',
      error: failureMsg
    };
  }

  let body = null;
  try {
    body = typeof res.json === 'function' ? await res.json() : null;
  } catch (err) {
    console.error('[pri-box-email] Risposta JSON Resend non valida:', err && err.message);
    return {
      ok: false,
      status: 502,
      code: 'EMAIL_INVALID_RESPONSE',
      error: 'Risposta non valida dal servizio invio email'
    };
  }

  const emailId = (body && typeof body.id === 'string') ? body.id.trim() : '';
  if (!emailId) {
    console.error('[pri-box-email] ID email mancante nella risposta Resend');
    return {
      ok: false,
      status: 502,
      code: 'EMAIL_INVALID_RESPONSE',
      error: 'Conferma invio email incompleta da Resend'
    };
  }

  return { ok: true, emailId };
}

function formatEurFromCents(cents) {
  const num = Number(cents || 0) / 100;
  return new Intl.NumberFormat('it-IT', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(num);
}

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatIsoDateIt(iso) {
  if (!iso) return 'N/D';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('it-IT', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC'
  }) + ' (UTC)';
}

/**
 * Costruisce oggetto, testo e HTML completi per la notifica di incasso ad admin@bluearroyo.it.
 */
function buildAdminCashoutEmailPayload({
  box,
  project,
  clientCode,
  clientName,
  accountHolder,
  iban,
  requestedAtIso
}) {
  const payout = computeBoxPayout(box.capitalCents, box.roiAnnualPercent);
  const capitalEur = formatEurFromCents(payout.capitalCents);
  const interestEur = formatEurFromCents(payout.interestCents);
  const totalPayoutEur = formatEurFromCents(payout.totalPayoutCents);
  const minTotalEur = formatEurFromCents(payout.minTotalPayoutCents);
  const maxTotalEur = formatEurFromCents(payout.maxTotalPayoutCents);

  const projectName = (project && project.name) || box.projectName || box.projectId;
  const projectLocation = (project && project.location) || box.projectLocation || 'Toscana';
  const projectTypology = (project && project.typology) || box.projectTypology || 'Operazione Toscan Costruzioni';
  const closedDateStr = formatIsoDateIt(box.closedAt);
  const reopenDateStr = formatIsoDateIt(box.reopenAt);
  const requestedDateStr = formatIsoDateIt(requestedAtIso);
  const closedMovement = box.closedMovementLabel || box.paymentTrace || box.sourceTxKey || box.boxId;

  const subject = `[Toscan Costruzioni · Incasso Box ${box.boxId}] ${clientName || clientCode} · Totale ${totalPayoutEur}`;

  const text = [
    'RICHIESTA DI PAGAMENTO INCASSO BOX INVESTIMENTO',
    '==============================================',
    `Data richiesta cliente: ${requestedDateStr}`,
    `Cliente: ${clientName || clientCode} (Codice: ${clientCode})`,
    '',
    '1. ESTREMI BANCARI PER BONIFICO DI LIQUIDAZIONE',
    `Intestatario conto: ${accountHolder}`,
    `IBAN: ${iban}`,
    '',
    '2. DETTAGLI BOX INVESTIMENTO E PROGETTO ASSOCIATO',
    `ID Box: ${box.boxId}`,
    `Progetto associato: ${projectName} (${box.projectId})`,
    `Localita / Tipologia: ${projectLocation} — ${projectTypology}`,
    `Stato precedente alla richiesta: ${box.status}`,
    '',
    '3. CHIUSURA INIZIALE, RIAPERTURA (+12 MESI) E TRACCIABILITA',
    `Data chiusura versamento iniziale: ${closedDateStr} (${box.closedAt})`,
    `Movimento chiusura iniziale: ${closedMovement}`,
    `Tracciabilita pagamento originale (paymentTrace): ${box.paymentTrace}`,
    `Data riapertura (+12 mesi): ${reopenDateStr} (${box.reopenAt})`,
    '',
    '4. CONTEGGIO LIQUIDAZIONE (100% VALORE BOX + INTERESSI)',
    `Valore capitale Box (100%): ${capitalEur}`,
    `Percentuale interessi applicata: ${payout.roiAnnualPercent}% annuale (fascia ufficiale: ${ROI_RANGE_LABEL})`,
    `Importo interessi da pagare (${payout.roiAnnualPercent}%): ${interestEur}`,
    `Totale complessivo da liquidare (100% Box + interessi): ${totalPayoutEur}`,
    `Riferimento fascia contrattuale 15% - 20%: da ${minTotalEur} a ${maxTotalEur}`,
    '',
    'Generato automaticamente da Toscan Costruzioni · Area Clienti PRI (BLUEARROYO S.R.L.).'
  ].join('\n');

  const html = `
<!DOCTYPE html>
<html lang="it">
<body style="font-family:Inter,Arial,sans-serif;background:#F6F6F7;color:#0A0A0B;padding:24px;margin:0;">
  <div style="max-width:640px;margin:0 auto;background:#FFFFFF;border:1px solid #E4E4E7;border-radius:12px;padding:24px;">
    <p style="font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#52525B;margin:0 0 8px;">Toscan Costruzioni · BLUEARROYO S.R.L.</p>
    <h1 style="font-size:20px;margin:0 0 16px;color:#0A0A0B;">Richiesta di Pagamento Incasso Box</h1>
    <p style="font-size:14px;line-height:1.5;margin:0 0 20px;">
      Il cliente <strong>${escapeHtml(clientName || clientCode)}</strong> (codice <code>${escapeHtml(clientCode)}</code>) ha richiesto l'incasso della Box riaperta in data ${escapeHtml(requestedDateStr)}.
    </p>

    <div style="border:1px solid #18181B;border-radius:10px;padding:16px;margin-bottom:16px;background:#FAFAFA;">
      <h2 style="font-size:14px;text-transform:uppercase;letter-spacing:0.04em;margin:0 0 10px;">Estremi Bancari Cliente</h2>
      <p style="margin:4px 0;font-size:14px;"><strong>Intestatario:</strong> ${escapeHtml(accountHolder)}</p>
      <p style="margin:4px 0;font-size:14px;"><strong>IBAN:</strong> <code>${escapeHtml(iban)}</code></p>
    </div>

    <div style="border:1px solid #E4E4E7;border-radius:10px;padding:16px;margin-bottom:16px;">
      <h2 style="font-size:14px;text-transform:uppercase;letter-spacing:0.04em;margin:0 0 10px;">Dati Box &amp; Tracciabilita Versamento Iniziale</h2>
      <p style="margin:4px 0;font-size:14px;"><strong>ID Box:</strong> <code>${escapeHtml(box.boxId)}</code></p>
      <p style="margin:4px 0;font-size:14px;"><strong>Progetto associato:</strong> ${escapeHtml(projectName)} (<code>${escapeHtml(box.projectId)}</code>)</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Localita / Tipologia:</strong> ${escapeHtml(projectLocation)} · ${escapeHtml(projectTypology)}</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Data chiusura versamento iniziale:</strong> ${escapeHtml(closedDateStr)} (<code>${escapeHtml(box.closedAt)}</code>)</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Movimento chiusura iniziale:</strong> ${escapeHtml(closedMovement)}</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Tracciabilita pagamento (paymentTrace):</strong> <code>${escapeHtml(box.paymentTrace)}</code></p>
      <p style="margin:4px 0;font-size:14px;"><strong>Data riapertura (+12 mesi):</strong> ${escapeHtml(reopenDateStr)} (<code>${escapeHtml(box.reopenAt)}</code>)</p>
    </div>

    <div style="border:1px solid #E4E4E7;border-radius:10px;padding:16px;background:#FFFFFF;">
      <h2 style="font-size:14px;text-transform:uppercase;letter-spacing:0.04em;margin:0 0 10px;">Conteggio Liquidazione</h2>
      <p style="margin:4px 0;font-size:14px;"><strong>100% Valore della Box:</strong> ${escapeHtml(capitalEur)}</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Interessi (${escapeHtml(String(payout.roiAnnualPercent))}% ROI annuale · fascia ${escapeHtml(ROI_RANGE_LABEL)}):</strong> ${escapeHtml(interestEur)}</p>
      <p style="margin:10px 0 4px;font-size:16px;"><strong>Totale complessivo da liquidare: ${escapeHtml(totalPayoutEur)}</strong></p>
      <p style="margin:4px 0;font-size:12px;color:#52525B;">Fascia di rendimento 15% – 20%: ${escapeHtml(minTotalEur)} – ${escapeHtml(maxTotalEur)}</p>
    </div>
  </div>
</body>
</html>`.trim();

  return {
    to: [ADMIN_PAYOUT_EMAIL],
    subject,
    text,
    html,
    payout
  };
}

/**
 * Invia l'email ad admin@bluearroyo.it in modalita fail-closed tramite Resend API.
 */
async function sendAdminCashoutEmail(params, deps = {}) {
  const payload = buildAdminCashoutEmailPayload(params);
  const res = await dispatchResendEmail({
    to: payload.to,
    subject: payload.subject,
    text: payload.text,
    html: payload.html
  }, deps, 'Invio email ad amministrazione non riuscito: richiesta di incasso non completata');
  if (!res.ok) return res;
  return {
    ok: true,
    emailId: res.emailId,
    to: ADMIN_PAYOUT_EMAIL,
    subject: payload.subject,
    payout: payload.payout
  };
}

/**
 * Invia all'investitore (con copia interna ad admin@bluearroyo.it e info@bluearroyo.it)
 * il riepilogo + copia PDF allegata del Contratto di Investimento BLUEARROYO S.R.L.
 */
async function sendInvestorContractCopyEmail(contractRecord, pdfBuffer, deps = {}) {
  const rec = contractRecord || {};
  const customerEmail = String(rec.acceptedByEmail || '').trim().toLowerCase();
  if (!customerEmail) {
    return { ok: false, status: 400, code: 'MISSING_CUSTOMER_EMAIL', error: 'Email investitore mancante' };
  }
  const safeCode = String(rec.clientCode || 'INV').replace(/[^A-Za-z0-9._-]/g, '_');
  const acceptedStr = formatIsoDateIt(rec.acceptedAt);
  const subject = `[BLUEARROYO S.R.L. · Toscan Costruzioni] Copia Contratto di Investimento (${rec.clientCode || safeCode})`;

  const text = [
    `Gentile ${rec.acceptedByName || 'Investitore'},`,
    '',
    'in allegato trovi la copia PDF del Contratto di Investimento BLUEARROYO S.R.L. (Toscan Costruzioni) da te accettato telematicamente.',
    '',
    `Codice Investitore: ${rec.clientCode || '-'}`,
    `Versione Contratto: ${rec.contractVersion || '-'}`,
    `Data e ora accettazione: ${acceptedStr} (${rec.acceptedAt || '-'})`,
    `IP di sottoscrizione: ${rec.acceptedIp || 'unknown'}`,
    `Impronta crittografica SHA-256: ${rec.contractHash || '-'}`,
    '',
    'Dati societari ufficiali:',
    'BLUEARROYO S.R.L. · Via Matteo Palmieri 20/R, 50122 Firenze (FI)',
    'P.IVA / C.F. 07480210488 · REA FI-706161 · PEC bluearroyosrl@pec.it · SDI M5UXCR1 · info@bluearroyo.it'
  ].join('\n');

  const html = `
<!DOCTYPE html>
<html lang="it">
<body style="font-family:Inter,Arial,sans-serif;background:#F6F6F7;color:#0A0A0B;padding:24px;margin:0;">
  <div style="max-width:640px;margin:0 auto;background:#FFFFFF;border:1px solid #E4E4E7;border-radius:12px;padding:24px;">
    <p style="font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#52525B;margin:0 0 8px;">BLUEARROYO S.R.L. · Toscan Costruzioni</p>
    <h1 style="font-size:20px;margin:0 0 12px;color:#0A0A0B;">Copia Contratto di Investimento Firmato</h1>
    <p style="font-size:14px;line-height:1.5;margin:0 0 16px;">
      Gentile <strong>${escapeHtml(rec.acceptedByName || 'Investitore')}</strong>, alleghiamo la copia PDF del Contratto di Investimento sottoscritto e archiviato.
    </p>
    <div style="border:1px solid #18181B;border-radius:10px;padding:16px;margin-bottom:16px;background:#FAFAFA;">
      <p style="margin:4px 0;font-size:14px;"><strong>Codice Investitore:</strong> <code>${escapeHtml(rec.clientCode || '-')}</code></p>
      <p style="margin:4px 0;font-size:14px;"><strong>Versione:</strong> <code>${escapeHtml(rec.contractVersion || '-')}</code></p>
      <p style="margin:4px 0;font-size:14px;"><strong>Accettato il:</strong> ${escapeHtml(acceptedStr)} (<code>${escapeHtml(rec.acceptedAt || '-')}</code>)</p>
      <p style="margin:4px 0;font-size:14px;"><strong>SHA-256:</strong> <code style="word-break:break-all;">${escapeHtml(rec.contractHash || '-')}</code></p>
    </div>
    <p style="font-size:12px;color:#52525B;margin:0;">
      BLUEARROYO S.R.L. · Via Matteo Palmieri 20/R, 50122 Firenze (FI) · P.IVA / C.F. 07480210488 · REA FI-706161 · SDI M5UXCR1 · info@bluearroyo.it
    </p>
  </div>
</body>
</html>`.trim();

  const bcc = [ADMIN_PAYOUT_EMAIL, INFO_OFFICE_EMAIL].filter(e => e !== customerEmail);
  const attachments = pdfBuffer && Buffer.isBuffer(pdfBuffer)
    ? [{ filename: `Contratto-Investimento-BLUEARROYO-${safeCode}.pdf`, content: pdfBuffer.toString('base64') }]
    : undefined;

  const res = await dispatchResendEmail({
    to: [customerEmail],
    bcc,
    replyTo: INFO_OFFICE_EMAIL,
    subject,
    text,
    html,
    attachments
  }, deps, 'Invio copia PDF contratto via email non riuscito');
  if (!res.ok) return res;
  return { ok: true, emailId: res.emailId, to: customerEmail, bcc };
}

/**
 * Invia richiesta coordinate IBAN ufficiali via email (Regola Zero: zero IBAN inventati).
 */
async function sendBankTransferCoordsRequestEmail({
  clientCode,
  clientName,
  investorEmail,
  project,
  amountEur,
  contract,
  requestedAtIso
}, deps = {}) {
  const projName = (project && project.name) || 'Progetto Toscan Costruzioni';
  const amountFormatted = formatEurFromCents(Math.round(Number(amountEur || 0) * 100));
  const reqDateStr = formatIsoDateIt(requestedAtIso);
  const subject = `[Toscan Costruzioni · Richiesta IBAN Bonifico] ${clientName || clientCode} · ${projName} (${amountFormatted})`;

  const text = [
    'RICHIESTA COORDINATE BANCARIE UFFICIALI PER BONIFICO BOX INVESTIMENTO',
    `Data richiesta: ${reqDateStr}`,
    `Investitore: ${clientName || clientCode} (Codice: ${clientCode})`,
    `Email investitore: ${investorEmail || 'non indicata'}`,
    `Progetto selezionato: ${projName} (${(project && project.projectId) || '-'})`,
    `Importo previsto: ${amountFormatted}`,
    `Contratto accettato il: ${(contract && contract.acceptedAt) || '-'} (SHA-256: ${(contract && contract.contractHash) || '-'})`,
    '',
    'Si prega di rispondere al cliente fornendo le coordinate IBAN ufficiali di BLUEARROYO S.R.L. e la causale dedicata.'
  ].join('\n');

  const html = `
<!DOCTYPE html>
<html lang="it">
<body style="font-family:Inter,Arial,sans-serif;background:#F6F6F7;color:#0A0A0B;padding:24px;margin:0;">
  <div style="max-width:640px;margin:0 auto;background:#FFFFFF;border:1px solid #E4E4E7;border-radius:12px;padding:24px;">
    <p style="font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#52525B;margin:0 0 8px;">Toscan Costruzioni · BLUEARROYO S.R.L.</p>
    <h1 style="font-size:20px;margin:0 0 12px;">Richiesta Coordinate IBAN Ufficiali</h1>
    <p style="font-size:14px;margin:0 0 14px;">Un investitore con contratto accettato ha richiesto le coordinate bancarie ufficiali per effettuare un bonifico.</p>
    <div style="border:1px solid #18181B;border-radius:10px;padding:16px;background:#FAFAFA;">
      <p style="margin:4px 0;font-size:14px;"><strong>Investitore:</strong> ${escapeHtml(clientName || clientCode)} (<code>${escapeHtml(clientCode)}</code>)</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Email:</strong> ${escapeHtml(investorEmail || 'N/D')}</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Progetto:</strong> ${escapeHtml(projName)}</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Importo:</strong> ${escapeHtml(amountFormatted)}</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Contratto SHA-256:</strong> <code>${escapeHtml((contract && contract.contractHash) || '-')}</code></p>
    </div>
  </div>
</body>
</html>`.trim();

  const res = await dispatchResendEmail({
    to: [ADMIN_PAYOUT_EMAIL, INFO_OFFICE_EMAIL],
    replyTo: investorEmail || INFO_OFFICE_EMAIL,
    subject,
    text,
    html
  }, deps, 'Impossibile inviare la richiesta coordinate IBAN via email');
  if (!res.ok) return res;
  return { ok: true, emailId: res.emailId };
}

async function sendBoxInvestmentConfirmationEmail({
  clientCode,
  clientName,
  investorEmail,
  projectName,
  amountCents,
  sessionId,
  paidAtIso
}, deps = {}) {
  const recipient = String(investorEmail || '').trim().toLowerCase();
  const toList = recipient ? [recipient] : [ADMIN_PAYOUT_EMAIL];
  const bccList = recipient ? [ADMIN_PAYOUT_EMAIL, INFO_OFFICE_EMAIL].filter(e => e !== recipient) : [];
  const amountEur = formatEurFromCents(amountCents);
  const paidStr = formatIsoDateIt(paidAtIso);
  const subject = `[Toscan Costruzioni · Conferma Box Investimento] ${projectName} · ${amountEur}`;
  const text = [
    `Gentile ${clientName || clientCode},`,
    '',
    `confermiamo la registrazione della tua nuova Box Investimento (+12 mesi) su ${projectName}.`,
    `Importo registrato: ${amountEur}`,
    `Codice Investitore: ${clientCode}`,
    `Riferimento Stripe: ${sessionId || '-'}`,
    `Data registrazione: ${paidStr}`,
    '',
    'Puoi consultare la tua Box attiva e la data di riapertura (+12 mesi) nell’Area Riservata: https://toscancostruzioni.it/stato-cantiere',
    '',
    'BLUEARROYO S.R.L. · Via Matteo Palmieri 20/R, 50122 Firenze (FI) · P.IVA 07480210488'
  ].join('\n');
  const html = `
<!DOCTYPE html>
<html lang="it">
<body style="font-family:Inter,Arial,sans-serif;background:#F6F6F7;color:#0A0A0B;padding:24px;margin:0;">
  <div style="max-width:640px;margin:0 auto;background:#FFFFFF;border:1px solid #E4E4E7;border-radius:12px;padding:24px;">
    <p style="font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#52525B;margin:0 0 8px;">Toscan Costruzioni · BLUEARROYO S.R.L.</p>
    <h1 style="font-size:20px;margin:0 0 12px;">Nuova Box Investimento Registrata (+12 mesi)</h1>
    <p style="font-size:14px;margin:0 0 14px;">Gentile <strong>${escapeHtml(clientName || clientCode)}</strong>, il versamento è stato confermato e la tua Box Investimento è attiva.</p>
    <div style="border:1px solid #18181B;border-radius:10px;padding:16px;background:#FAFAFA;">
      <p style="margin:4px 0;font-size:14px;"><strong>Progetto:</strong> ${escapeHtml(projectName)}</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Importo Box (100%):</strong> ${escapeHtml(amountEur)}</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Rendimento atteso:</strong> 15% – 20% ROI annuale</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Data registrazione:</strong> ${escapeHtml(paidStr)}</p>
      <p style="margin:4px 0;font-size:14px;"><strong>Riferimento Stripe:</strong> <code>${escapeHtml(sessionId || '-')}</code></p>
    </div>
  </div>
</body>
</html>`.trim();
  return dispatchResendEmail({
    to: toList,
    bcc: bccList,
    replyTo: INFO_OFFICE_EMAIL,
    subject,
    text,
    html
  }, deps, 'Invio conferma Box Investimento non riuscito');
}

module.exports = {
  ADMIN_PAYOUT_EMAIL,
  INFO_OFFICE_EMAIL,
  formatEurFromCents,
  buildAdminCashoutEmailPayload,
  sendAdminCashoutEmail,
  sendInvestorContractCopyEmail,
  sendBankTransferCoordsRequestEmail,
  sendBoxInvestmentConfirmationEmail
};
