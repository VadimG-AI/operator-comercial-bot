/**
 * Paginile CRM randate pe server (B05 pașii 3 și 4), în română, cu stilul panoului existent (`/assets/dashboard.css`):
 * pagina de start `/crm`, formularul „Comandă nouă”, lista comenzilor, fișa comenzii și paginile de refuz / negăsit.
 * Orice text care vine din baza de date sau din cont trece prin `escapeHtml`.
 */
import { CRM_COURIER_CHOICES, CRM_ORDER_SOURCES } from "../crm/crmFormConstants.js";
import {
  ORDER_COURIERS,
  ORDER_FILTER_TEXT_MAX_LENGTH,
  ORDER_LIST_PAGE_SIZE,
  canOnOrderPage,
  courierLabel,
  createdByTypeLabel,
  orderSourceLabel,
  type OrderDetailView,
  type OrderListFilters,
  type OrderListResult,
} from "../crm/crmOrderQueries.js";
import { STATUS_ACTION_DEFINITIONS, describeStatusSync } from "../crm/orderStatusActions.js";
import { can, type CrmPage, type CrmPermissionUser, type CrmRole } from "../crm/permissions.js";
import { CRM_ORDER_FORM_SCRIPT } from "./crmOrderFormScript.js";
import { CRM_ORDER_STATUS_SCRIPT } from "./crmOrderStatusScript.js";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

export const CRM_ROLE_LABELS: Readonly<Record<CrmRole, string>> = {
  owner: "Proprietar",
  operator: "Operator",
  caller: "Apeluri",
  logistics: "Logistică",
  content: "Conținut",
  accounting: "Contabilitate",
};

export interface CrmPageUser {
  displayName: string;
  role: CrmRole;
  /** Pagina contului (operatorii); `null` la rolurile cu ambele pagini. */
  page: CrmPage | null;
}

const STYLE = `<style>
.crm-who { margin-block: .25rem 1rem; color: #5a5148; }
.crm-form label { display: block; margin-block: .75rem; font-weight: 600; }
.crm-form input, .crm-form select, .crm-form textarea { display: block; width: 100%; box-sizing: border-box; min-height: 2.75rem; margin-top: .25rem; padding: .5rem .75rem; font: inherit; font-weight: 400; border: 1px solid #d7d0c5; border-radius: .5rem; background: #fff; color: inherit; }
.crm-form input[aria-invalid="true"] { border-color: #a63d2f; }
.crm-form textarea { min-height: 5rem; }
.crm-form input:focus-visible, .crm-form select:focus-visible, .crm-form textarea:focus-visible { outline: 3px solid #6f4f37; outline-offset: 2px; }
@media (min-width: 52rem) { .crm-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 1rem; } }
.crm-hint { margin-block: .35rem; color: #5a5148; }
.crm-customer { margin-block: .35rem; font-weight: 600; }
.crm-orders, #product-results { margin-block: .35rem; padding-left: 1.25rem; }
#product-results { list-style: none; padding-left: 0; }
.crm-product { display: block; width: 100%; min-height: 2.75rem; margin: .25rem 0; text-align: left; }
.crm-line { border: 1px solid #d7d0c5; border-radius: .5rem; padding: 1rem; margin-block: .75rem; }
.crm-line h3 { margin-block: 0 .5rem; }
.crm-total { font-size: 1.25rem; margin-block: 1rem; }
.crm-result { border-radius: .5rem; padding: .75rem 1rem; margin-block: 1rem; }
.crm-result:empty { display: none; }
.crm-result p, .crm-result ul { margin-block: .25rem; }
.crm-result-ok { background: #e6f2e6; border: 1px solid #7fb27f; }
.crm-result-warn { background: #fdf3dc; border: 1px solid #d9b45a; }
.crm-result-error { background: #fbe7e4; border: 1px solid #c97b70; }
.crm-result-info { background: #eef0f4; border: 1px solid #b7bdc9; }
.crm-notice { background: #fdf3dc; border: 1px solid #d9b45a; border-radius: .5rem; padding: .25rem 1rem; margin-block: .75rem; }
.crm-notice p { margin-block: .35rem; }
.crm-filters { margin-block: 1rem; }
.crm-filters button { margin-right: .5rem; }
.crm-table-wrap { overflow-x: auto; }
.crm-table { border-collapse: collapse; width: 100%; background: #fff; font-size: .95rem; }
.crm-table th, .crm-table td { border-bottom: 1px solid #e6e0d6; padding: .5rem .6rem; text-align: left; vertical-align: top; }
.crm-table th { color: #5a5148; white-space: nowrap; }
.crm-pager { display: flex; flex-wrap: wrap; gap: 1.5rem; margin-block: 1rem; }
.crm-dl { display: grid; grid-template-columns: minmax(0, 1fr); margin-block: .5rem; }
.crm-dl dt { font-weight: 600; color: #5a5148; }
.crm-dl dd { margin: 0 0 .5rem; overflow-wrap: anywhere; }
@media (min-width: 40rem) { .crm-dl { grid-template-columns: minmax(8rem, 14rem) minmax(0, 1fr); gap: .35rem 1rem; } .crm-dl dd { margin: 0; } }
.crm-task, .crm-message { border: 1px solid #d7d0c5; border-radius: .5rem; padding: .25rem 1rem; margin-block: .5rem; }
.crm-task p, .crm-message p { margin-block: .35rem; }
.crm-message-inbound { background: #f6f4ef; }
.crm-message-outbound { background: #eef0f4; }
.crm-message-meta { color: #5a5148; font-size: .85rem; }
.crm-message-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.crm-items { margin-block: .35rem; padding-left: 1.25rem; }
.crm-status-actions { margin-block: .75rem; }
.crm-status-actions button { min-height: 2.75rem; margin: .25rem .5rem .25rem 0; }
</style>`;

function head(title: string): string {
  return `<!doctype html>
<html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escapeHtml(title)}</title><link rel="stylesheet" href="/assets/dashboard.css">${STYLE}</head>`;
}

function who(user: CrmPageUser): string {
  const page = user.page === null ? "" : ` · pagina ${escapeHtml(user.page)}`;
  return `<p class="crm-who">${escapeHtml(user.displayName)} · ${escapeHtml(CRM_ROLE_LABELS[user.role])}${page}</p>`;
}

/**
 * Pagina de start CRM: pentru orice cont autentificat; link „Comenzi” numai cu dreptul de a vedea comenzile
 * (`canViewOrders`) și „Comandă nouă” numai cu dreptul de a crea comenzi.
 */
export function renderCrmHome(user: CrmPageUser, options: { canCreateOrder: boolean; canViewOrders?: boolean }): string {
  const links: string[] = [];
  if (options.canViewOrders === true) links.push(`<p><a href="/crm/comenzi">Comenzi</a></p>`);
  if (options.canCreateOrder) links.push(`<p><a href="/crm/comanda-noua">Comandă nouă</a></p>`);
  const actions =
    links.length > 0 ? links.join("\n") : `<p class="crm-hint">Contul tău nu are acțiuni disponibile în acest ecran.</p>`;
  return `${head("CRM Skin Look")}
<body><main><h1>CRM Skin Look</h1>
${who(user)}
<section aria-labelledby="crm-actions-title"><h2 id="crm-actions-title">Acțiuni</h2>
${actions}
</section></main></body></html>`;
}

/** Pagina de refuz (403) pentru ecranele CRM. */
export function renderCrmForbidden(user: CrmPageUser, message: string): string {
  return `${head("Acces refuzat — CRM Skin Look")}
<body><main><h1>Acces refuzat</h1>
${who(user)}
<p>${escapeHtml(message)}</p>
<p><a href="/crm">Înapoi la CRM</a></p></main></body></html>`;
}

/** Pagina „negăsit” (404) pentru ecranele CRM. */
export function renderCrmNotFound(user: CrmPageUser, message: string): string {
  return `${head("Negăsit — CRM Skin Look")}
<body><main><h1>Negăsit</h1>
${who(user)}
<p>${escapeHtml(message)}</p>
<p><a href="/crm/comenzi">Înapoi la listă</a></p></main></body></html>`;
}

/**
 * Formularul „Comandă nouă”. `pages` sunt paginile pe care contul poate crea comenzi: o singură pagină (operatorul)
 * se afișează ca text, două (owner, apeluri) devin selector.
 */
export function renderCrmOrderForm(user: CrmPageUser, pages: readonly CrmPage[]): string {
  const pageField =
    pages.length > 1
      ? `<label for="page">Pagina CRM
<select id="page" name="page">${pages.map((page) => `<option value="${escapeHtml(page)}">${escapeHtml(page)}</option>`).join("")}</select></label>`
      : `<p class="crm-hint">Pagina CRM: <strong>${escapeHtml(pages[0] ?? "")}</strong></p>`;
  const courierOptions = CRM_COURIER_CHOICES.map(
    (choice) => `<option value="${escapeHtml(choice)}">${escapeHtml(choice)}</option>`,
  ).join("");
  // Decizia proprietarului 16.11.2026: la contul de apeluri (Operator) sursa implicită e „O” (comanda din apel);
  // pentru comenzile din mesaje ea o poate schimba.
  const defaultSource = user.role === "caller" ? "O" : (CRM_ORDER_SOURCES[0]?.code ?? "");
  const sourceOptions = CRM_ORDER_SOURCES.map((source) => {
    const text = source.label === "" ? source.code : `${source.code} — ${source.label}`;
    // Prima opțiune e selectată oricum de browser; atributul se pune doar când implicitul e altul.
    const selected = source.code === defaultSource && source.code !== CRM_ORDER_SOURCES[0]?.code ? " selected" : "";
    return `<option value="${escapeHtml(source.code)}"${selected}>${escapeHtml(text)}</option>`;
  }).join("");

  return `${head("Comandă nouă — CRM Skin Look")}
<body><main><h1>Comandă nouă</h1>
${who(user)}
<p><a href="/crm">Înapoi la CRM</a></p>
<form id="order-form" class="crm-form" novalidate>
<section aria-labelledby="client-title"><h2 id="client-title">Client</h2>
<label for="phone">Telefon (se caută clientul după număr)
<input id="phone" name="phone" type="tel" inputmode="tel" autocomplete="off" required></label>
<div id="customer-result" aria-live="polite"></div>
<div class="crm-grid">
<label for="name">Nume și prenume
<input id="name" name="name" autocomplete="off" maxlength="200" required></label>
<label for="address">Adresă de livrare
<input id="address" name="address" autocomplete="off" maxlength="500" required></label>
<label for="courier">Curier
<select id="courier" name="courier">${courierOptions}</select></label>
<label for="source">Sursa comenzii
<select id="source" name="source" data-default="${escapeHtml(defaultSource)}">${sourceOptions}</select></label>
</div>
${pageField}
<label for="comment">Comentariu (opțional)
<textarea id="comment" name="comment" maxlength="1000"></textarea></label>
</section>
<section aria-labelledby="products-title"><h2 id="products-title">Produse</h2>
<label for="product-search">Caută produs după SKU sau denumire
<input id="product-search" type="search" autocomplete="off"></label>
<ul id="product-results" aria-live="polite"></ul>
<div id="lines"></div>
<p class="crm-total">Total: <strong id="total">0.00</strong> MDL</p>
</section>
<button id="save" type="submit">Salvează</button>
<div id="result" class="crm-result" role="status" aria-live="polite"></div>
</form>
<script>${CRM_ORDER_FORM_SCRIPT}</script>
</main></body></html>`;
}

/* ------------------------------------------------------------------------------------------------
 * Lista comenzilor și fișa comenzii (B05 pas 4)
 * ---------------------------------------------------------------------------------------------- */

const NO_DATA_YET = "Fără date încă";
const BLANK = "—";

/** Contul din pagină ca subiect al verificărilor `can(...)`: a ajuns aici autentificat și activ. */
function actorOf(user: CrmPageUser): CrmPermissionUser {
  return { role: user.role, page: user.page, active: true };
}

/** Textul scăpat, sau „—” când lipsește. */
function textOrBlank(value: string | null | undefined): string {
  return value === null || value === undefined || value.trim() === "" ? BLANK : escapeHtml(value);
}

function noData(): string {
  return `<p class="crm-hint">${NO_DATA_YET}</p>`;
}

function valueAttribute(value: string | null): string {
  return value === null ? "" : ` value="${escapeHtml(value)}"`;
}

/** Adresa listei cu filtrele valide; `p` apare numai de la a doua pagină. */
function orderListUrl(filters: OrderListFilters, pageNumber: number): string {
  const params = new URLSearchParams();
  if (filters.from !== null) params.set("de", filters.from);
  if (filters.to !== null) params.set("pana", filters.to);
  if (filters.page !== null) params.set("pagina", filters.page);
  if (filters.status !== null) params.set("status", filters.status);
  if (filters.source !== null) params.set("sursa", filters.source);
  if (filters.courier !== null) params.set("curier", filters.courier);
  if (filters.q !== null) params.set("q", filters.q);
  if (pageNumber > 1) params.set("p", String(pageNumber));
  const query = params.toString();
  return query === "" ? "/crm/comenzi" : `/crm/comenzi?${query}`;
}

function filterForm(filters: OrderListFilters, pages: readonly CrmPage[], canSearchPhone: boolean): string {
  const pageOptions = [
    `<option value="">Toate</option>`,
    ...pages.map(
      (page) => `<option value="${escapeHtml(page)}"${filters.page === page ? " selected" : ""}>${escapeHtml(page)}</option>`,
    ),
  ].join("");
  const courierOptions = [
    `<option value="">Toți</option>`,
    ...ORDER_COURIERS.map(
      (courier) =>
        `<option value="${courier.code}"${filters.courier === courier.code ? " selected" : ""}>${escapeHtml(`${courier.name} (${courier.sheetNames})`)}</option>`,
    ),
  ].join("");
  const searchLabel = canSearchPhone ? "Caută (telefon, nume sau ID S/D)" : "Caută (nume sau ID S/D)";
  return `<form method="get" action="/crm/comenzi" class="crm-form crm-filters">
<div class="crm-grid">
<label for="f-de">De la
<input id="f-de" name="de" type="date"${valueAttribute(filters.from)}></label>
<label for="f-pana">Până la
<input id="f-pana" name="pana" type="date"${valueAttribute(filters.to)}></label>
<label for="f-pagina">Pagina CRM
<select id="f-pagina" name="pagina">${pageOptions}</select></label>
<label for="f-status">Status
<input id="f-status" name="status" maxlength="${ORDER_FILTER_TEXT_MAX_LENGTH}" autocomplete="off"${valueAttribute(filters.status)}></label>
<label for="f-sursa">Sursa
<input id="f-sursa" name="sursa" maxlength="${ORDER_FILTER_TEXT_MAX_LENGTH}" autocomplete="off"${valueAttribute(filters.source)}></label>
<label for="f-curier">Curier
<select id="f-curier" name="curier">${courierOptions}</select></label>
<label for="f-q">${searchLabel}
<input id="f-q" name="q" type="search" maxlength="${ORDER_FILTER_TEXT_MAX_LENGTH}" autocomplete="off"${valueAttribute(filters.q)}></label>
</div>
<button type="submit">Caută</button><a href="/crm/comenzi">Șterge filtrele</a>
</form>`;
}

/**
 * Lista comenzilor (`GET /crm/comenzi`). Telefonul se arată numai când serviciul l-a dat (`showPhone`) și contul are
 * `order.view_phone` pe toate paginile din listă; altfel nici coloana nu există în HTML.
 */
export function renderCrmOrderList(user: CrmPageUser, list: OrderListResult): string {
  const actor = actorOf(user);
  const showPhone =
    list.showPhone && list.pages.length > 0 && list.pages.every((page) => can(actor, "order.view_phone", { page }));
  // Statusul plății (B05 pas 5) la fel ca telefonul: numai cu `payment.view` pe toate paginile din listă.
  const showPayment =
    list.showPayment && list.pages.length > 0 && list.pages.every((page) => can(actor, "payment.view", { page }));

  const notices = list.notices.map((notice) => `<div class="crm-notice" role="status"><p>${escapeHtml(notice)}</p></div>`).join("\n");

  const headers = [
    "Data",
    "ID CRM",
    "Sursa",
    "Client",
    ...(showPhone ? ["Telefon"] : []),
    "Produse",
    "Total",
    "Status",
    "Status comandă",
    "Status livrare",
    ...(showPayment ? ["Status plată"] : []),
    "Curier",
    "Pagina",
    "Fișa",
  ];
  const rows = list.rows
    .map((row) => {
      const cells = [
        textOrBlank(row.date),
        textOrBlank(row.crmId),
        textOrBlank(row.source),
        textOrBlank(row.customerName),
        ...(showPhone ? [textOrBlank(row.phone)] : []),
        textOrBlank(row.products),
        `${escapeHtml(row.total)} ${escapeHtml(row.currency)}`,
        textOrBlank(row.status),
        textOrBlank(row.statuses.order),
        textOrBlank(row.statuses.delivery),
        ...(showPayment ? [textOrBlank(row.statuses.payment)] : []),
        textOrBlank(row.courier),
        textOrBlank(row.page),
        `<a href="/crm/comenzi/${encodeURIComponent(row.id)}">Deschide</a>`,
      ];
      return `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
    })
    .join("\n");
  const table =
    list.rows.length === 0
      ? `<p>Nicio comandă găsită.</p>`
      : `<div class="crm-table-wrap"><table class="crm-table">
<thead><tr>${headers.map((header) => `<th scope="col">${header}</th>`).join("")}</tr></thead>
<tbody>
${rows}
</tbody></table></div>`;

  const previous =
    list.pageNumber > 1
      ? `<a rel="prev" href="${escapeHtml(orderListUrl(list.filters, list.pageNumber - 1))}">Pagina anterioară</a>`
      : "";
  const next = list.hasNext
    ? `<a rel="next" href="${escapeHtml(orderListUrl(list.filters, list.pageNumber + 1))}">Pagina următoare</a>`
    : "";
  const pager = previous === "" && next === "" ? "" : `<nav class="crm-pager" aria-label="Paginare">${previous}${next}</nav>`;

  return `${head("Comenzi — CRM Skin Look")}
<body><main><h1>Comenzi</h1>
${who(user)}
<p><a href="/crm">Înapoi la CRM</a></p>
${notices}
${filterForm(list.filters, list.pages, showPhone)}
<p class="crm-hint">Pagina ${list.pageNumber} · cele mai noi comenzi întâi, ${ORDER_LIST_PAGE_SIZE} pe pagină.</p>
${table}
${pager}
</main></body></html>`;
}

function section(id: string, title: string, body: string): string {
  return `<section aria-labelledby="${id}"><h2 id="${id}">${title}</h2>
${body}
</section>`;
}

function definitions(items: ReadonlyArray<readonly [string, string]>): string {
  return `<dl class="crm-dl">${items.map(([term, value]) => `<dt>${term}</dt><dd>${value}</dd>`).join("")}</dl>`;
}

/** Foaia CRM după sursa dovezii de import sau, la comenzile fără ea, după pagina comenzii. */
function sheetName(source: string | null, page: CrmPage | null): string {
  switch (source) {
    case "crm_skin":
      return "CRM Skin";
    case "crm_online":
      return "CRM Online";
    case "trend_spot":
      return "Trend Spot (import B04)";
    case null:
      return page === "Skin Look" ? "CRM Skin" : page === "Online" ? "CRM Online" : BLANK;
    default:
      return source;
  }
}

function joinRows(rowNumbers: readonly number[]): string {
  return rowNumbers.length === 0 ? BLANK : rowNumbers.join(", ");
}

/**
 * Fișa comenzii (`GET /crm/comenzi/:id`), numai citire. Secțiunile cu date personale (telefon, conversație) și plata se
 * arată numai când contul are dreptul pe pagina comenzii (`order.view_phone`, respectiv `payment.view`), chiar dacă
 * `order` le conține.
 */
export function renderCrmOrderDetail(user: CrmPageUser, order: OrderDetailView): string {
  const actor = actorOf(user);
  const phoneAllowed = canOnOrderPage(actor, "order.view_phone", order.page);
  const showConversation = phoneAllowed && order.conversation !== null;
  const showPayments = order.payments !== null && canOnOrderPage(actor, "payment.view", order.page);

  const createdBy = (() => {
    const label = createdByTypeLabel(order.createdBy.type);
    const author = order.createdBy.name ?? order.createdBy.id;
    return author === null ? escapeHtml(label) : `${escapeHtml(label)}: ${escapeHtml(author)}`;
  })();
  const orderSection = section(
    "sec-order",
    "Comanda",
    definitions([
      ["ID intern", `<code>${escapeHtml(order.id)}</code>`],
      ["ID CRM (S/D)", textOrBlank(order.crmId)],
      ["Data comenzii", textOrBlank(order.date)],
      ["Înregistrată în sistem", textOrBlank(order.registeredAt)],
      ["Pagina", order.page === null ? "fără pagină" : escapeHtml(order.page)],
      ["Sursa (canal)", textOrBlank(order.channel)],
      ["Originea (source)", `${escapeHtml(orderSourceLabel(order.source))} (${escapeHtml(order.source)})`],
      ["Creată de", createdBy],
      ["Comentariu", textOrBlank(order.comment)],
    ]),
  );

  // B05 pas 5: cele trei statusuri (numai citire), starea scrierii în foaie și butoanele de status permise contului.
  const currentStatusItems: Array<readonly [string, string]> = [
    ["Comanda", textOrBlank(order.statuses.order)],
    ["Livrarea", textOrBlank(order.statuses.delivery)],
  ];
  if (showPayments && order.statuses.payment !== null) currentStatusItems.push(["Plata", textOrBlank(order.statuses.payment)]);
  if (order.statusSync !== null) {
    currentStatusItems.push([
      "Sincronizare cu foaia",
      escapeHtml(
        describeStatusSync({
          state: order.statusSync.state,
          sheetStatus: order.statusSync.sheetStatus,
          crmStatus: order.statusSync.toStatus,
        }),
      ),
    ]);
  }
  // Butoanele se oferă numai pentru ce poate contul pe pagina comenzii, chiar dacă fișa conține mai multe acțiuni.
  const statusButtons = order.statusActions.filter((candidate) =>
    canOnOrderPage(actor, STATUS_ACTION_DEFINITIONS[candidate.action].permission, order.page),
  );
  const statusActionsHtml =
    statusButtons.length === 0
      ? ""
      : `<div id="status-actions" class="crm-status-actions" data-order-id="${escapeHtml(order.id)}">${statusButtons
          .map(
            (candidate) =>
              `<button type="button" class="crm-status-action" data-action="${escapeHtml(candidate.action)}" data-label="${escapeHtml(candidate.label)}" data-confirm="${candidate.confirm ? "1" : "0"}">${escapeHtml(candidate.label)}</button>`,
          )
          .join("")}</div>
<div id="status-result" class="crm-result" role="status" aria-live="polite"></div>
<script>${CRM_ORDER_STATUS_SCRIPT}</script>`;
  const currentStatusSection = section("sec-statuses", "Status", `${definitions(currentStatusItems)}\n${statusActionsHtml}`);

  const customerItems: Array<readonly [string, string]> = [];
  if (order.customer.name !== null) customerItems.push(["Nume", escapeHtml(order.customer.name)]);
  if (phoneAllowed && order.customer.phone !== null) customerItems.push(["Telefon", escapeHtml(order.customer.phone)]);
  if (order.customer.address !== null) customerItems.push(["Adresa", escapeHtml(order.customer.address)]);
  const customerSection = section("sec-customer", "Clientul", customerItems.length === 0 ? noData() : definitions(customerItems));

  const linesSection = section(
    "sec-lines",
    "Produsele",
    order.lines.length === 0
      ? noData()
      : `<div class="crm-table-wrap"><table class="crm-table">
<thead><tr><th scope="col">SKU</th><th scope="col">Denumire</th><th scope="col">Cantitate</th><th scope="col">Preț</th><th scope="col">Suma</th></tr></thead>
<tbody>
${order.lines
  .map(
    (line) =>
      `<tr><td>${escapeHtml(line.sku)}</td><td>${escapeHtml(line.name)}</td><td>${line.quantity}</td><td>${escapeHtml(line.unitPrice)}</td><td>${escapeHtml(line.lineTotal)}</td></tr>`,
  )
  .join("\n")}
</tbody></table></div>
<p class="crm-total">Total: <strong>${escapeHtml(order.total)} ${escapeHtml(order.currency)}</strong></p>`,
  );

  const statusItems: Array<readonly [string, string]> = [];
  if (order.legacyStatus !== null) statusItems.push(["Status în foaie", escapeHtml(order.legacyStatus)]);
  statusItems.push(["Status în sistem", escapeHtml(order.status)]);
  const statusSection = section(
    "sec-status",
    "Istoricul statusurilor",
    `${definitions(statusItems)}
${
  order.statusEvents.length === 0
    ? noData()
    : `<ul class="crm-items">${order.statusEvents
        .map((event) => `<li>${escapeHtml(event.at)} · ${escapeHtml(event.from ?? "(creată)")} → ${escapeHtml(event.to)}</li>`)
        .join("")}</ul>`
}`,
  );

  const conversationSection = showConversation
    ? section(
        "sec-conversation",
        "Conversația",
        !order.conversation || order.conversation.length === 0
          ? noData()
          : `<p class="crm-hint">Ultimele mesaje, în ordine cronologică.</p>
${order.conversation
  .map(
    (message) =>
      `<article class="crm-message crm-message-${message.direction === "inbound" ? "inbound" : "outbound"}"><p class="crm-message-meta">${message.direction === "inbound" ? "Primit" : "Trimis"} · ${escapeHtml(message.at)}</p><p class="crm-message-text">${message.text === null ? "(fără text)" : escapeHtml(message.text)}</p></article>`,
  )
  .join("\n")}`,
      )
    : "";

  const callsSection = section(
    "sec-calls",
    "Apelurile",
    order.tasks.length === 0
      ? noData()
      : order.tasks
          .map((task) => {
            const attempts =
              task.attempts.length === 0
                ? ""
                : `<ul class="crm-items">${task.attempts
                    .map(
                      (attempt) =>
                        `<li>Încercarea ${attempt.attemptNumber} · ${escapeHtml(attempt.startedAt)}${attempt.endedAt === null ? "" : ` – ${escapeHtml(attempt.endedAt)}`} · ${escapeHtml(attempt.result)}${attempt.nextStep === null ? "" : ` · următorul pas: ${escapeHtml(attempt.nextStep)}`}</li>`,
                    )
                    .join("")}</ul>`;
            return `<article class="crm-task"><p><strong>${escapeHtml(task.type)}</strong> · ${escapeHtml(task.status)} · scadent ${escapeHtml(task.dueAt)}${task.completedAt === null ? "" : ` · încheiat ${escapeHtml(task.completedAt)}`}</p>${task.nextStep === null ? "" : `<p>Următorul pas: ${escapeHtml(task.nextStep)}</p>`}${task.result === null ? "" : `<p>Rezultat: ${escapeHtml(task.result)}</p>`}${attempts}</article>`;
          })
          .join("\n"),
  );

  const deliveryItems: Array<readonly [string, string]> = [];
  if (order.courier !== null) deliveryItems.push(["Curier în comandă", escapeHtml(order.courier)]);
  if (order.delivery !== null) {
    const delivery = order.delivery;
    deliveryItems.push(["Curier", escapeHtml(courierLabel(null, delivery.courier) ?? delivery.courier)]);
    deliveryItems.push(["AWB (cod extern)", delivery.externalCode === null ? BLANK : `<code>${escapeHtml(delivery.externalCode)}</code>`]);
    deliveryItems.push(["Status livrare", escapeHtml(delivery.status)]);
    deliveryItems.push(["Predată la", escapeHtml(delivery.handedOverAt)]);
    if (delivery.contactResult !== null) deliveryItems.push(["Rezultat contact", escapeHtml(delivery.contactResult)]);
    if (delivery.nextAttemptAt !== null) deliveryItems.push(["Următoarea încercare", escapeHtml(delivery.nextAttemptAt)]);
    if (delivery.comment !== null) deliveryItems.push(["Comentariul curierului", escapeHtml(delivery.comment)]);
  }
  const deliveryEvents =
    order.delivery === null || order.delivery.events.length === 0
      ? ""
      : `<ul class="crm-items">${order.delivery.events
          .map((event) => {
            const parts = [escapeHtml(event.at), escapeHtml(event.type)];
            if (event.attemptNumber !== null) parts.push(`încercarea ${event.attemptNumber}`);
            if (event.contactResult !== null) parts.push(`contact: ${escapeHtml(event.contactResult)}`);
            if (event.nextAttemptAt !== null) parts.push(`următoarea: ${escapeHtml(event.nextAttemptAt)}`);
            if (event.comment !== null) parts.push(escapeHtml(event.comment));
            return `<li>${parts.join(" · ")}</li>`;
          })
          .join("")}</ul>`;
  const deliverySection = section(
    "sec-delivery",
    "Livrarea",
    deliveryItems.length === 0 ? noData() : `${definitions(deliveryItems)}${deliveryEvents}`,
  );

  const paymentSection = showPayments
    ? section(
        "sec-payment",
        "Plata",
        !order.payments || order.payments.length === 0
          ? noData()
          : order.payments
              .map((payment) =>
                definitions([
                  ["Furnizor", escapeHtml(courierLabel(null, payment.provider) ?? payment.provider)],
                  ["ID plată", escapeHtml(payment.externalPaymentId)],
                  ["Document", escapeHtml(payment.sourceDocument)],
                  ["Primită la", escapeHtml(payment.receivedAt)],
                  ["Sumă brută", escapeHtml(payment.gross)],
                  ["Comision", escapeHtml(payment.commission)],
                  ["Sumă netă", escapeHtml(payment.net)],
                  ["Status plată", escapeHtml(payment.status)],
                  ["Potrivire", `${escapeHtml(payment.matchStatus)} (${escapeHtml(payment.matchMethod)})`],
                  ["Diferență", textOrBlank(payment.difference)],
                  ["Motiv", textOrBlank(payment.reasonCode)],
                ]),
              )
              .join("\n"),
      )
    : "";

  const sheet = order.sheet;
  const sheetItems: Array<readonly [string, string]> = [];
  if (sheet.record !== null || sheet.writeStatus !== null || sheet.writeRowNumbers.length > 0) {
    sheetItems.push(["Foaia", escapeHtml(sheetName(sheet.record?.source ?? null, order.page))]);
    sheetItems.push(["Rândul", escapeHtml(joinRows(sheet.record !== null && sheet.record.rowNumbers.length > 0 ? sheet.record.rowNumbers : sheet.writeRowNumbers))]);
    if (sheet.record !== null) {
      sheetItems.push(["ID din foaie", escapeHtml(sheet.record.crmId)]);
      sheetItems.push(["Importat la", escapeHtml(sheet.record.importedAt)]);
    }
    if (sheet.writeStatus === null) {
      // Comanda preluată din foaie (are rândul legat): nu s-a scris nimic de aplicație, deci nu există stare de scriere.
      if (sheet.record !== null) sheetItems.push(["Scrierea în foaie", "nu se aplică (comanda a venit din foaie)"]);
    } else {
      const parts = [escapeHtml(sheet.writeStatus)];
      if (sheet.writeErrorCode !== null) parts.push(`eroare: ${escapeHtml(sheet.writeErrorCode)}`);
      if (sheet.writtenAt !== null) parts.push(`scrisă la ${escapeHtml(sheet.writtenAt)}`);
      sheetItems.push(["Scrierea în foaie", parts.join(" · ")]);
    }
  }
  const sheetSection = section("sec-sheet", "Rândul din foaie", sheetItems.length === 0 ? noData() : definitions(sheetItems));

  return `${head("Fișa comenzii — CRM Skin Look")}
<body><main><h1>Fișa comenzii</h1>
${who(user)}
<p><a href="/crm/comenzi">Înapoi la listă</a> · <a href="/crm">Înapoi la CRM</a></p>
${[orderSection, currentStatusSection, customerSection, linesSection, statusSection, conversationSection, callsSection, deliverySection, paymentSection, sheetSection]
  .filter((part) => part !== "")
  .join("\n")}
</main></body></html>`;
}
