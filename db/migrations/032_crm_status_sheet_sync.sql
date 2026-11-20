-- B05 pas 5: coada schimbărilor de status făcute în CRM, de scris în coloana `Statut` (L) a foii `Precomenzi`.
-- Schimbarea se salvează în Data Core (`orders.status` și `orders.legacy_status`) în aceeași tranzacție cu rândul de aici;
-- bucla `crm:import --loop` (singurul proces cu acces Google) o scrie în foaie, după ce verifică valoarea din foaie.
-- Fără date personale: numai ID-ul comenzii, pagina, valorile de status și coduri de eroare.
CREATE TABLE IF NOT EXISTS crm_status_sheet_writes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  page text NOT NULL
    CHECK (page IN ('Skin Look', 'Online')),
  -- Valoarea pe care comanda o avea în foaie când s-a făcut schimbarea: scrierea se face numai dacă foaia o mai are.
  from_legacy_status text NOT NULL
    CHECK (from_legacy_status ~ '[^[:space:]]'),
  to_legacy_status text NOT NULL
    CHECK (to_legacy_status ~ '[^[:space:]]'),
  actor_id text NOT NULL
    CHECK (actor_id ~ '[^[:space:]]'),
  idempotency_key text NOT NULL UNIQUE
    CHECK (idempotency_key ~ '[^[:space:]]'),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'writing', 'written', 'conflict', 'needs_operator')),
  attempts integer NOT NULL DEFAULT 0
    CHECK (attempts >= 0),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_status_sheet_writes_status_idx
  ON crm_status_sheet_writes (status);

CREATE INDEX IF NOT EXISTS crm_status_sheet_writes_order_idx
  ON crm_status_sheet_writes (order_id, created_at DESC);

-- O singură schimbare activă pe comandă: o a doua, înainte de scriere, actualizează intenția rândului existent.
CREATE UNIQUE INDEX IF NOT EXISTS crm_status_sheet_writes_one_active_per_order_idx
  ON crm_status_sheet_writes (order_id)
  WHERE status IN ('pending', 'writing');
