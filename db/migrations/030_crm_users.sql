-- B05 pas 1: conturi și roluri pentru CRM-ul propriu.
-- Matricea rolurilor: knowledge/DECISIONS.md, „Matricea rolurilor CRM-ului propriu” (15.11.2026).
-- Parola se păstrează numai ca hash argon2. Autentificările și modificările conturilor se scriu
-- în `audit_log` (entity_type = 'crm_user'), fără parolă și fără hash.
CREATE TABLE IF NOT EXISTS crm_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE
    CONSTRAINT crm_users_username_format_check
    CHECK (username = lower(username) AND username ~ '^[a-z0-9._-]{3,50}$'),
  display_name text NOT NULL,
  role text NOT NULL
    CHECK (role IN ('owner', 'operator', 'caller', 'logistics', 'content', 'accounting')),
  page text
    CHECK (page IS NULL OR page IN ('Skin Look', 'Online')),
  password_hash text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  -- Operatorul lucrează pe o singură pagină (Skin Look sau Online, ca `orders.page`); celelalte roluri nu au pagină proprie.
  CONSTRAINT crm_users_page_matches_role_check
    CHECK (
      (role = 'operator' AND page IS NOT NULL)
      OR (role <> 'operator' AND page IS NULL)
    )
);
