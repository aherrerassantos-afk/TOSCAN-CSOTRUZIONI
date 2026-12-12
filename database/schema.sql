-- ============================================================
-- TOSCAN COSTRUZIONI (Part of Blue Arroyo Group) - Database Schema
-- Hospitality & Living General Contractor | Firenze, Toscana
-- Specializzazioni: Hotel, Agriturismi, Student Hotel, Short & Medium Term
-- Modelli di Business: Crowdfunding Chiuso per Transazione | Unico Investitore
-- Email: toscancostruzioni@bluearroyo.it | Sito: https://toscancostruzioni.it
-- ============================================================

-- Tabella azienda (configurazione)
CREATE TABLE IF NOT EXISTS azienda (
  id INTEGER PRIMARY KEY,
  nome TEXT NOT NULL DEFAULT 'Toscan Costruzioni',
  gruppo TEXT NOT NULL DEFAULT 'Blue Arroyo Group',
  settore TEXT DEFAULT 'Hospitality & Living General Contractor (Hotel, Agriturismi, Student Hotel, Short & Medium Term)',
  anno_fondazione INTEGER DEFAULT 2005,
  sede TEXT DEFAULT 'Firenze, Toscana, Italia',
  email TEXT DEFAULT 'toscancostruzioni@bluearroyo.it',
  telefono TEXT DEFAULT '+39 351 038 0392',
  sito TEXT DEFAULT 'https://toscancostruzioni.it',
  referente TEXT DEFAULT 'Andres Julian Herrera Santos',
  email_referente TEXT DEFAULT 'admin@bluearroyo.it',
  aggiornato_il TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Tabella servizi e asset class
CREATE TABLE IF NOT EXISTS servizi (
  id TEXT PRIMARY KEY,
  nome TEXT NOT NULL,
  descrizione TEXT,
  prezzo_min_mq REAL,
  prezzo_max_mq REAL,
  prezzo_fisso REAL,
  percentuale_lavori REAL,
  attivo INTEGER DEFAULT 1,
  creato_il TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Tabella progetti & operazioni immobiliari
CREATE TABLE IF NOT EXISTS progetti (
  id TEXT PRIMARY KEY,
  nome TEXT NOT NULL,
  tipo TEXT,                  -- Short & Medium Term, Boutique Hotel, Agriturismo & Resort, Student Hotel (PBSA)
  modello_business TEXT,      -- 'Crowdfunding Chiuso' | 'Unico Investitore'
  unita_chiavi TEXT,          -- es. '14 Suites', '42 Camere', '12 Suite + Spa'
  cliente TEXT,
  nazionalita_cliente TEXT,
  localita TEXT,
  mq REAL,
  anno_inizio INTEGER,
  anno_fine INTEGER,
  stato TEXT DEFAULT 'In Corso',
  budget_contrattuale REAL,
  budget_finale REAL,
  scostamento_budget_pct REAL,
  durata_mesi INTEGER,
  ritardo_giorni INTEGER DEFAULT 0,
  roi_target TEXT,            -- es. '14.8% IRR', '11.5% Yield'
  valutazione_cliente INTEGER,
  note TEXT,
  creato_il TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Tabella lead, investitori e committenti
CREATE TABLE IF NOT EXISTS lead (
  id TEXT PRIMARY KEY,
  nome_contatto TEXT NOT NULL,
  email TEXT,
  telefono TEXT,
  nazionalita TEXT,
  modello_interesse TEXT,     -- 'Crowdfunding Chiuso' | 'Unico Investitore'
  tipo_immobile TEXT,         -- Asset class hospitality richiesta
  localita TEXT,
  mq_stimati REAL,
  budget_dichiarato REAL,
  preventivo_emesso REAL,
  stato TEXT DEFAULT 'Nuovo Lead',
  data_richiesta DATE,
  canale TEXT,
  note TEXT,
  creato_il TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ============================================================
-- DATI INIZIALI
-- ============================================================

INSERT OR IGNORE INTO azienda (id, nome, gruppo) VALUES (1, 'Toscan Costruzioni', 'Blue Arroyo Group');

-- Catalogo esclusivo dei 3 progetti ufficiali estratti dai PDF (Regola Zero — nessun importo interno inventato)
INSERT OR IGNORE INTO progetti (id, nome, tipo, modello_business, unita_chiavi, cliente, nazionalita_cliente, localita, mq, anno_inizio, anno_fine, stato, budget_contrattuale, budget_finale, scostamento_budget_pct, durata_mesi, ritardo_giorni, roi_target, valutazione_cliente, note) VALUES
  ('villa-greve-chianti', 'Villa Greve in Chianti', 'Tenuta Rurale · Hotel, Suite & Serviced Apartments', NULL, 'Hotel rooms, suites & serviced apartments', NULL, NULL, 'Greve in Chianti (Chianti)', NULL, NULL, NULL, 'Attivo', NULL, NULL, NULL, NULL, 0, '15% - 20% ROI annuale', NULL, 'Trasformazione di tenuta rurale storica in destinazione ricettiva boutique con ristorante, spa, jacuzzi, piscina, scuderia ed esperienza winery (chianti (1) 2.pdf).'),
  ('via-della-billona-lucca', 'Via della Billona', 'Tenuta Rurale · 8–9 Appartamenti Indipendenti (Short-Term)', NULL, '8–9 appartamenti indipendenti', NULL, NULL, 'Via della Billona, Lucca', 860, NULL, NULL, 'Attivo', NULL, NULL, NULL, NULL, 0, '15% - 20% ROI annuale', NULL, 'Complesso rurale storico su oltre 860 m2 con corte interna e oltre 3 ettari di uliveti a circa 4 km dal centro di Lucca (Via della Billona, Lucca.pdf).'),
  ('hotel-boutique-firenze', 'Hotel Boutique Firenze', 'Boutique Hotel', NULL, 'Camere en-suite, cucina/sala condivisa e terrazza', NULL, NULL, 'Firenze', NULL, NULL, NULL, 'Attivo', NULL, NULL, NULL, NULL, 0, '15% - 20% ROI annuale', NULL, 'Riqualificazione di edificio esistente a Firenze in boutique hotel intimo con camere private, spazi comuni e terrazza (HOTEL BOUTIQUE 2.pdf).');
