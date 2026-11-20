/**
 * Valorile comune formularului „Comandă nouă” (B05 pas 3): serviciul de creare, scrierea în foaie și pagina HTML
 * le citesc din același loc, ca lista din ecran și cea validată pe server să nu se despartă.
 */

import type { CrmPage } from "./permissions.js";

/** `orders.source` al comenzilor create din formular. Cheia din foaie este `crm_form:<orders.id>`. */
export const CRM_FORM_SOURCE = "crm_form";

/** Valorile din coloana `Pagina` a foilor (și din `orders.page_raw`); `orders.page` are `Skin Look` și `Online`. */
export const CRM_SHEET_PAGE_VALUE: Readonly<Record<CrmPage, string>> = {
  "Skin Look": "Skin",
  Online: "Online",
};

/** Statutul cu care intră în foaie (și în `orders.legacy_status`): precomandă, până o confirmă operatorul. */
export const CRM_FORM_LEGACY_STATUS = "1. Precomanda";

/** `orders.status` al comenzilor din formular; același cu cel în care importul mapează `1. Precomanda`. */
export const CRM_FORM_ORDER_STATUS = "pre_order";

/**
 * Litera din coloana `Sursa`: de unde a venit comanda. Sensurile sunt cele din `knowledge/memory.md`
 * (F Facebook, I Instagram, T Telegram, O operator/up-sell, L landing, S site, V Viber); pentru `W` nu există o
 * semnificație documentată, deci rămâne doar litera.
 */
export const CRM_ORDER_SOURCES = [
  { code: "F", label: "Facebook" },
  { code: "I", label: "Instagram" },
  { code: "O", label: "Operator (up-sell)" },
  { code: "L", label: "Landing" },
  { code: "S", label: "Site" },
  { code: "V", label: "Viber" },
  { code: "T", label: "Telegram" },
  { code: "W", label: "" },
] as const;

export type CrmOrderSourceCode = (typeof CRM_ORDER_SOURCES)[number]["code"];

/** Curierul cum apare în coloana `Livrat` a foii; `mapCrmCourier` (importul) îl duce la codul din Data Core. */
export const CRM_COURIER_CHOICES = ["NP adresa", "NP of", "Posta", "Victor"] as const;

export type CrmCourierChoice = (typeof CRM_COURIER_CHOICES)[number];

export const MIN_LINE_QUANTITY = 1;
export const MAX_LINE_QUANTITY = 99;
/** O comandă din formular are puține produse; limita apără foaia și baza de o cerere greșită. */
export const MAX_ORDER_LINES = 20;

export const MAX_NAME_LENGTH = 200;
export const MAX_ADDRESS_LENGTH = 500;
export const MAX_COMMENT_LENGTH = 1000;
export const MAX_PRICE_REASON_LENGTH = 500;

/** Cheia de idempotență generată de formular (UUID sau un șir aleator asemănător). */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,100}$/;

/** Scrierea în foaie se încearcă cel mult de atâtea ori (prima, de la salvare, și reîncercările din buclă). */
export const MAX_SHEET_WRITE_ATTEMPTS = 5;

/** O scriere rămasă în `writing` (sau în `pending`) mai mult de atât se consideră întreruptă și se reia. */
export const STALE_SHEET_CLAIM_MINUTES = 5;

/**
 * Coloanele A..O ale foilor CRM (Data … Coment) sunt cele care decid dacă un rând e ocupat. Coloana P (`suma`) poate
 * avea formule pe rânduri pregătite și goale (CRM Online), iar după O mai urmează coloanele managerului și `External key`.
 */
export const CRM_FORM_BASE_COLUMN_COUNT = 15;

/** Codurile din `exceptions` ale scrierii în foaie. Fără date personale în `details`. */
export const CRM_FORM_EXCEPTION_CODES = {
  sheetWriteFailed: "crm_form_sheet_write_failed",
  /** Altcineva a scris în același rând între timp: nu s-a suprascris nimic, comanda se reîncearcă pe alt rând. */
  sheetWriteConflict: "crm_form_sheet_write_conflict",
  sheetWriteExhausted: "crm_form_sheet_write_exhausted",
} as const;

/** Începutul codului de eroare al unui conflict de scriere (`sheet_write_conflict:<rânduri>`). */
export const SHEET_WRITE_CONFLICT_CODE = "sheet_write_conflict";

/** Acțiunile din `audit_log` (entity_type = 'order'; fără date personale). */
export const CRM_FORM_AUDIT_ACTIONS = {
  created: "crm_order_created",
  priceOverride: "crm_order_price_override",
  sheetWriteFailed: "crm_order_sheet_write_failed",
} as const;
