'use strict';

const {
  ROI_RANGE_LABEL,
  computeBoxPayout
} = require('./pri-projects');

const ADMIN_PAYOUT_EMAIL = 'admin@bluearroyo.it';
const RESEND_API_URL = 'https://api.resend.com/emails';
const EMAIL_TIMEOUT_MS = 8000;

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
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const apiKey = (env.RESEND_API_KEY || '').trim();
  const fromEmail = (env.EMAIL_FROM || 'Toscan Costruzioni <noreply@bluearroyo.it>').trim();

  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      code: 'EMAIL_NOT_CONFIGURED',
      error: 'Servizio invio email amministrativa non configurato (RESEND_API_KEY assente)'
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

  const payload = buildAdminCashoutEmailPayload(params);

  let res;
  try {
    res = await fetchImpl(RESEND_API_URL, {
      method: 'POST',
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: fromEmail,
        to: payload.to,
        subject: payload.subject,
        text: payload.text,
        html: payload.html
      })
    });
  } catch (err) {
    console.error('[pri-box-email] Errore rete Resend:', err && err.message);
    return {
      ok: false,
      status: 502,
      code: 'EMAIL_DELIVERY_FAILED',
      error: 'Errore di rete durante l’invio della notifica di incasso'
    };
  }

  if (!res || !res.ok) {
    const errText = res && typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    console.error('[pri-box-email] Resend risposta non ok:', res && res.status, errText.slice(0, 200));
    return {
      ok: false,
      status: 502,
      code: 'EMAIL_DELIVERY_FAILED',
      error: 'Invio email ad amministrazione non riuscito: richiesta di incasso non completata'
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
      error: 'Risposta non valida dal servizio invio email: richiesta di incasso non completata'
    };
  }

  const emailId = (body && typeof body.id === 'string') ? body.id.trim() : '';
  if (!emailId) {
    console.error('[pri-box-email] ID email mancante nella risposta Resend');
    return {
      ok: false,
      status: 502,
      code: 'EMAIL_INVALID_RESPONSE',
      error: 'Conferma invio email incompleta da Resend: richiesta di incasso non completata'
    };
  }

  return {
    ok: true,
    emailId,
    to: ADMIN_PAYOUT_EMAIL,
    subject: payload.subject,
    payout: payload.payout
  };
}

module.exports = {
  ADMIN_PAYOUT_EMAIL,
  formatEurFromCents,
  buildAdminCashoutEmailPayload,
  sendAdminCashoutEmail
};
