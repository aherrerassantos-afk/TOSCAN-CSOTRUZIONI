/* Form dossier PDF Villa Greve in Chianti: nome + WhatsApp o email -> /api/lead (CRM) */
(function () {
  'use strict';
  var PROJECT = 'Dossier PDF Villa Greve in Chianti';
  var FALLBACK = ' Scrivici su WhatsApp al +39 351 038 0392.';

  function emailOk(v) { return v.length <= 160 && v.indexOf('..') === -1 && /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(v); }
  function phoneOk(v) { var d = String(v).replace(/\D/g, ''); return v.length <= 40 && d.length >= 6 && d.length <= 20 && /^[0-9+().\s-]+$/.test(v); }
  function pageLang() { return String(document.documentElement.lang || 'it').toLowerCase().indexOf('en') === 0 ? 'en' : 'it'; }

  function setStatus(form, msg, isError) {
    var el = form.querySelector('[data-dossier-status]');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('is-error', !!isError);
  }

  function track(name, params) {
    try {
      if (window.BlueArroyoTracking && typeof window.BlueArroyoTracking.track === 'function') {
        window.BlueArroyoTracking.track(name, params);
      }
    } catch (e) {
      console.warn('[dossier-form] tracking non riuscito:', e && e.message);
    }
  }

  function done(form, btn, ok, msg) {
    form.dataset.submitting = '';
    if (btn) btn.disabled = false;
    setStatus(form, msg, !ok);
  }

  function submit(form, ev) {
    ev.preventDefault();
    if (form.dataset.submitting === '1') return;
    var el = form.elements;
    if (!el.name || !el.contact || !el.consent || !el.website) { console.warn('[dossier-form] campi mancanti'); return; }
    var name = el.name.value.trim();
    var contact = el.contact.value.trim();
    var source = form.getAttribute('data-source') || 'dossier-form';
    if (el.website.value) return;
    if (name.replace(/[<>]/g, '').trim().length < 2) { setStatus(form, 'Inserisci il tuo nome.', true); el.name.focus(); return; }
    var isMail = contact.indexOf('@') !== -1;
    if (!(isMail ? emailOk(contact) : phoneOk(contact))) {
      setStatus(form, 'Inserisci un numero WhatsApp o una email valida.', true); el.contact.focus(); return;
    }
    if (!el.consent.checked) { setStatus(form, 'Per procedere conferma l\u2019informativa privacy.', true); el.consent.focus(); return; }
    if (typeof window.fetch !== 'function') { setStatus(form, 'Browser non supportato.' + FALLBACK, true); return; }

    var btn = form.querySelector('button[type="submit"]');
    form.dataset.submitting = '1';
    if (btn) btn.disabled = true;
    setStatus(form, 'Invio in corso...', false);

    var payload = {
      source: source, lang: pageLang(), type: PROJECT, project: PROJECT, city: 'Greve in Chianti', name: name,
      phone: isMail ? '' : contact, email: isMail ? contact : '',
      note: 'Richiesta Dossier PDF Villa Greve in Chianti', website: '', pageUrl: location.href
    };
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 10000) : null;

    fetch('/api/lead', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      return res.json().then(function (data) {
        return { ok: Boolean(res.ok && data && data.ok), error: (data && data.error) || ('Errore ' + res.status + '.') };
      }, function (e) {
        console.warn('[dossier-form] risposta non JSON, HTTP ' + res.status, e && e.message);
        return { ok: false, error: 'Errore del servizio (' + res.status + ').' };
      });
    }, function (err) {
      console.warn('[dossier-form] invio fallito:', err && err.name, err && err.message);
      return { ok: false, error: err && err.name === 'AbortError' ? 'Tempo di attesa scaduto.' : 'Connessione non riuscita.' };
    }).then(function (r) {
      if (timer) clearTimeout(timer);
      if (r.ok) {
        track('generate_lead', { source: source, property_type: PROJECT, city: 'Greve in Chianti' });
        form.reset();
        done(form, btn, true, 'Richiesta ricevuta. Ti rispondiamo con il dossier; intanto puoi aprire il PDF qui sotto.');
      } else {
        done(form, btn, false, r.error + FALLBACK);
      }
    });
  }

  Array.prototype.forEach.call(document.querySelectorAll('form[data-dossier-form]'), function (f) {
    f.addEventListener('submit', function (ev) { submit(f, ev); });
    f.addEventListener('input', function () { var s = f.querySelector('[data-dossier-status]'); if (s && s.classList.contains('is-error')) { s.textContent = ''; s.classList.remove('is-error'); } });
  });
})();
