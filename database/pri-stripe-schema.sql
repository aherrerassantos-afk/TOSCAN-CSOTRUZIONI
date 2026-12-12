-- ============================================================================
-- TOSCAN COSTRUZIONI · BLUEARROYO S.R.L. (Piano 1)
-- Schema PostgreSQL / Supabase per Area Clienti PRI & Ledger Stripe Real-Time
-- Regola 0 CEO: dati strettamente interni per singolo cliente (RLS abilitata).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pri_clients (
  client_code TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  email TEXT,
  password_hash TEXT,
  total_budget_cents BIGINT NOT NULL DEFAULT 0 CHECK (total_budget_cents >= 0),
  total_portfolio_cents BIGINT NOT NULL DEFAULT 0 CHECK (total_portfolio_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.pri_clients
  ADD COLUMN IF NOT EXISTS password_hash TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_pri_clients_email
  ON public.pri_clients (LOWER(email))
  WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.pri_projects (
  id BIGSERIAL PRIMARY KEY,
  client_code TEXT NOT NULL REFERENCES public.pri_clients(client_code) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  phase_index INTEGER NOT NULL DEFAULT 1 CHECK (phase_index BETWEEN 1 AND 4),
  phase_label TEXT NOT NULL DEFAULT 'Studio & Due Diligence',
  phase_progress_pct INTEGER NOT NULL DEFAULT 25 CHECK (phase_progress_pct BETWEEN 0 AND 100),
  budget_cents BIGINT NOT NULL DEFAULT 0 CHECK (budget_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_code, project_id)
);

CREATE TABLE IF NOT EXISTS public.pri_transactions (
  tx_key TEXT PRIMARY KEY,
  client_code TEXT NOT NULL REFERENCES public.pri_clients(client_code) ON DELETE CASCADE,
  project_id TEXT NOT NULL DEFAULT 'default',
  project_name TEXT NOT NULL DEFAULT 'Commessa Toscan Costruzioni',
  stripe_event_id TEXT,
  payment_intent_id TEXT,
  charge_id TEXT,
  checkout_session_id TEXT,
  invoice_id TEXT,
  event_type TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'eur',
  gross_cents BIGINT NOT NULL DEFAULT 0 CHECK (gross_cents >= 0),
  refunded_cents BIGINT NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  net_cents BIGINT GENERATED ALWAYS AS (GREATEST(0, gross_cents - refunded_cents)) STORED,
  status TEXT NOT NULL DEFAULT 'paid',
  customer_email TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pri_transactions_client_occurred
  ON public.pri_transactions (client_code, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_pri_transactions_payment_intent
  ON public.pri_transactions (payment_intent_id);

CREATE TABLE IF NOT EXISTS public.pri_stripe_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  client_code TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.pri_pending_refunds (
  refund_key TEXT PRIMARY KEY,
  payment_intent_id TEXT,
  charge_id TEXT,
  refunded_cents BIGINT NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Sicurezza: RLS attiva con zero policy anonime (accesso esclusivo lato server)
ALTER TABLE public.pri_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pri_projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pri_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pri_stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pri_pending_refunds ENABLE ROW LEVEL SECURITY;
