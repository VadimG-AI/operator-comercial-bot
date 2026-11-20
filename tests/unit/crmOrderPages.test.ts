import { describe, expect, test } from "vitest";

import type {
  OrderDetailView,
  OrderListFilters,
  OrderListResult,
  OrderListRow,
} from "../../src/crm/crmOrderQueries.js";
import { CRM_ROLES, type CrmRole } from "../../src/crm/permissions.js";
import {
  renderCrmNotFound,
  renderCrmOrderDetail,
  renderCrmOrderList,
  type CrmPageUser,
} from "../../src/dashboard/crmPages.js";

const NO_FILTERS: OrderListFilters = { from: null, to: null, page: null, status: null, source: null, courier: null, q: null };
const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "33333333-3333-4333-8333-333333333333";
const PHONE = "069123456";

const viewer = (role: CrmRole, page: "Skin Look" | "Online" | null = null): CrmPageUser => ({
  displayName: `Cont ${role}`,
  role,
  page: role === "operator" ? (page ?? "Skin Look") : null,
});

const WITH_PHONE: readonly CrmRole[] = ["owner", "operator", "caller", "logistics"];
const WITHOUT_PHONE: readonly CrmRole[] = ["content", "accounting"];

function row(overrides: Partial<OrderListRow> = {}): OrderListRow {
  return {
    id: ID_A,
    date: "2026-11-10 09:30",
    crmId: "S9101",
    source: "F",
    customerName: "Ion Popescu",
    phone: PHONE,
    products: "Crema Avocado ×2; Crema dragon ×1",
    total: "760.00",
    currency: "MDL",
    status: "1. Precomanda",
    courier: "Victor",
    page: "Skin Look",
    statuses: { order: "Precomandă", delivery: "Nepredată", payment: null },
    ...overrides,
  };
}

function list(overrides: Partial<OrderListResult> = {}): OrderListResult {
  return {
    rows: [row()],
    pageNumber: 1,
    hasNext: false,
    filters: NO_FILTERS,
    notices: [],
    pages: ["Skin Look", "Online"],
    showPhone: true,
    showPayment: false,
    ...overrides,
  };
}

function detail(overrides: Partial<OrderDetailView> = {}): OrderDetailView {
  return {
    id: ID_A,
    crmId: "S9101",
    date: "2026-11-10 00:00",
    registeredAt: "2026-11-16 12:00",
    page: "Skin Look",
    channel: "F",
    source: "crm_skin",
    createdBy: { type: "legacy", id: null, name: null },
    comment: "Sună după ora 18",
    status: "pre_order",
    legacyStatus: "1. Precomanda",
    customer: { name: "Ion Popescu", phone: PHONE, address: "Str. Test 1, Chișinău" },
    lines: [
      { sku: "SD40985", name: "Crema Avocado", quantity: 2, unitPrice: "235.00", lineTotal: "470.00" },
      { sku: "SD80939", name: "Crema dragon", quantity: 1, unitPrice: "289.00", lineTotal: "289.00" },
    ],
    total: "759.00",
    currency: "MDL",
    statusEvents: [
      { at: "2026-11-16 12:00:00", from: null, to: "pre_order" },
      { at: "2026-11-16 13:30:15", from: "pre_order", to: "on_hold" },
    ],
    conversation: [
      { direction: "inbound", at: "2026-11-10 09:00", text: "Bună ziua, vreau crema" },
      { direction: "outbound", at: "2026-11-10 09:01", text: "Bună! Câte bucăți doriți?" },
    ],
    tasks: [
      {
        type: "call",
        status: "completed",
        dueAt: "2026-11-11 10:00",
        nextStep: null,
        result: "Comandă confirmată",
        completedAt: "2026-11-11 10:20",
        attempts: [{ attemptNumber: 1, startedAt: "2026-11-11 10:05", endedAt: "2026-11-11 10:07", result: "A răspuns", nextStep: null }],
      },
    ],
    courier: "Victor",
    delivery: {
      courier: "qcn",
      externalCode: "AWB-123",
      status: "handed_to_courier",
      handedOverAt: "2026-11-12 08:00",
      contactResult: null,
      nextAttemptAt: null,
      comment: null,
      events: [{ type: "handed_over", at: "2026-11-12 08:00", attemptNumber: null, contactResult: null, nextAttemptAt: null, comment: null }],
    },
    payments: [
      {
        provider: "qcn",
        externalPaymentId: "PAY-777",
        sourceDocument: "DOC-42",
        receivedAt: "2026-11-14 11:00",
        gross: "759.00",
        commission: "15.00",
        net: "744.00",
        status: "matched",
        matchStatus: "matched",
        difference: "0.00",
        reasonCode: null,
        matchMethod: "external_code_and_amount",
      },
    ],
    sheet: {
      record: { source: "crm_skin", crmId: "S9101", importedAt: "2026-11-16 12:00", rowNumbers: [5165] },
      writeStatus: null,
      writeRowNumbers: [],
      writeErrorCode: null,
      writtenAt: null,
    },
    statuses: { order: "Precomandă", delivery: "Nepredată", payment: "—" },
    statusActions: [],
    statusSync: null,
    ...overrides,
  };
}

function emptyDetail(overrides: Partial<OrderDetailView> = {}): OrderDetailView {
  return detail({
    crmId: null,
    comment: null,
    legacyStatus: null,
    customer: { name: null, phone: null, address: null },
    lines: [],
    statusEvents: [],
    conversation: [],
    tasks: [],
    courier: null,
    delivery: null,
    payments: [],
    sheet: { record: null, writeStatus: null, writeRowNumbers: [], writeErrorCode: null, writtenAt: null },
    ...overrides,
  });
}

const count = (html: string, text: string): number => html.split(text).length - 1;

describe("lista comenzilor", () => {
  test("arată datele rândului și un link spre fișă", () => {
    const html = renderCrmOrderList(viewer("owner"), list({ rows: [row(), row({ id: ID_B, crmId: null, courier: null, page: "Online" })] }));
    expect(html).toContain('<html lang="ro">');
    expect(html).toContain('href="/assets/dashboard.css"');
    expect(html).toContain("<h1>Comenzi</h1>");
    for (const cell of ["2026-11-10 09:30", "S9101", "F", "Ion Popescu", PHONE, "Crema Avocado ×2; Crema dragon ×1", "760.00 MDL", "1. Precomanda", "Victor", "Skin Look", "Online"]) {
      expect(html, cell).toContain(`<td>${cell}</td>`);
    }
    // Fără ID CRM sau fără curier, celula arată „—”.
    expect(html).toContain("<td>—</td>");
    expect(html).toContain(`href="/crm/comenzi/${ID_A}"`);
    expect(html).toContain(`href="/crm/comenzi/${ID_B}"`);
    expect(count(html, 'href="/crm/comenzi/')).toBe(2);
    for (const header of ["Data", "ID CRM", "Sursa", "Client", "Produse", "Total", "Status", "Curier", "Pagina"]) {
      expect(html, header).toMatch(new RegExp(`<th[^>]*>${header}</th>`));
    }
  });

  test.each(WITH_PHONE)("rolul %s vede coloana și telefonul", (role) => {
    // Operatorul vede numai pagina lui; celelalte roluri ambele.
    const html = renderCrmOrderList(viewer(role), list({ pages: role === "operator" ? ["Skin Look"] : ["Skin Look", "Online"] }));
    expect(html).toContain(`<td>${PHONE}</td>`);
    expect(html).toMatch(/<th[^>]*>Telefon<\/th>/);
  });

  test.each(WITHOUT_PHONE)("rolul %s nu vede telefonul: lipsește din HTML, chiar dacă lista îl conține", (role) => {
    const html = renderCrmOrderList(viewer(role), list({ showPhone: true, rows: [row({ phone: PHONE })] }));
    expect(html).not.toContain(PHONE);
    expect(html).not.toContain("Telefon");
    expect(html).not.toMatch(/37369123456/);
    // Restul rândului rămâne.
    expect(html).toContain("Ion Popescu");
  });

  test("telefonul nu apare nici când serviciul nu îl dă (showPhone false), chiar la owner", () => {
    const html = renderCrmOrderList(viewer("owner"), list({ showPhone: false, rows: [row({ phone: PHONE })] }));
    expect(html).not.toContain(PHONE);
    expect(html).not.toMatch(/<th[^>]*>Telefon<\/th>/);
  });

  test("textul care vine din baza de date e scăpat în fiecare coloană", () => {
    const evil = '<script>alert("x")</script>';
    const html = renderCrmOrderList(
      viewer("owner"),
      list({
        rows: [row({ customerName: evil, products: evil, status: evil, courier: evil, crmId: evil, source: evil, total: evil, date: evil, page: evil, phone: evil })],
      }),
    );
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
  });

  test("numele contului și mesajele valorilor ignorate sunt scăpate", () => {
    const html = renderCrmOrderList(
      { displayName: "<b>Cont</b>", role: "owner", page: null },
      list({ notices: ["Mesaj <i>periculos</i> & altele"] }),
    );
    expect(html).not.toContain("<b>Cont</b>");
    expect(html).toContain("&lt;b&gt;Cont&lt;/b&gt;");
    expect(html).not.toContain("<i>periculos</i>");
    expect(html).toContain("Mesaj &lt;i&gt;periculos&lt;/i&gt; &amp; altele");
  });

  test("filtrele se văd în formular, scăpate, și rămân în legăturile de paginare", () => {
    const filters: OrderListFilters = {
      from: "2026-11-01",
      to: "2026-11-15",
      page: "Online",
      status: 'a"b',
      source: "F",
      courier: "nova_post",
      q: 'Ion & "Maria"',
    };
    const html = renderCrmOrderList(viewer("owner"), list({ filters, pageNumber: 2, hasNext: true }));
    expect(html).toContain('<form method="get" action="/crm/comenzi"');
    expect(html).toContain('name="de" type="date" value="2026-11-01"');
    expect(html).toContain('name="pana" type="date" value="2026-11-15"');
    expect(html).toContain('<option value="Online" selected>');
    expect(html).toContain('<option value="nova_post" selected>');
    expect(html).toContain('name="status"');
    expect(html).toContain('value="a&quot;b"');
    expect(html).toContain('value="F"');
    expect(html).toContain("value=\"Ion &amp; &quot;Maria&quot;\"");
    const query = "de=2026-11-01&amp;pana=2026-11-15&amp;pagina=Online&amp;status=a%22b&amp;sursa=F&amp;curier=nova_post&amp;q=Ion+%26+%22Maria%22";
    expect(html).toContain(`<a rel="next" href="/crm/comenzi?${query}&amp;p=3">Pagina următoare</a>`);
    expect(html).toContain(`<a rel="prev" href="/crm/comenzi?${query}">Pagina anterioară</a>`);
    expect(html).toContain("Pagina 2");
  });

  test("paginarea: prima pagină fără „anterioară”, ultima fără „următoare”, fără filtre legătura e simplă", () => {
    const first = renderCrmOrderList(viewer("owner"), list({ hasNext: true }));
    expect(first).toContain('<a rel="next" href="/crm/comenzi?p=2">Pagina următoare</a>');
    expect(first).not.toContain("Pagina anterioară");
    const last = renderCrmOrderList(viewer("owner"), list({ pageNumber: 3, hasNext: false }));
    expect(last).toContain('<a rel="prev" href="/crm/comenzi?p=2">Pagina anterioară</a>');
    expect(last).not.toContain("Pagina următoare");
    const only = renderCrmOrderList(viewer("owner"), list());
    expect(only).not.toContain("Pagina anterioară");
    expect(only).not.toContain("Pagina următoare");
    const secondOfTwo = renderCrmOrderList(viewer("owner"), list({ pageNumber: 2 }));
    expect(secondOfTwo).toContain('<a rel="prev" href="/crm/comenzi">Pagina anterioară</a>');
  });

  test("lista goală spune că nu s-a găsit nimic și nu are tabel", () => {
    const html = renderCrmOrderList(viewer("owner"), list({ rows: [] }));
    expect(html).toContain("Nicio comandă găsită.");
    expect(html).not.toContain("<table");
  });

  test("selectorul de pagină arată numai paginile contului; câmpul de căutare spune ce poate căuta contul", () => {
    const operator = renderCrmOrderList(viewer("operator", "Skin Look"), list({ pages: ["Skin Look"] }));
    expect(operator).toContain('<option value="Skin Look"');
    expect(operator).not.toContain('<option value="Online"');
    expect(operator).toContain("telefon, nume sau ID");
    const content = renderCrmOrderList(viewer("content"), list({ showPhone: false }));
    expect(content).toContain("nume sau ID");
    expect(content).not.toContain("telefon");
    const both = renderCrmOrderList(viewer("owner"), list());
    expect(both).toContain('<option value="Skin Look"');
    expect(both).toContain('<option value="Online"');
  });

  test("filtrul de curier oferă cei cinci curieri din Data Core", () => {
    const html = renderCrmOrderList(viewer("owner"), list());
    for (const code of ["qcn", "nova_post", "posta_moldovei", "fan_courier", "evs_curier"]) {
      expect(html, code).toContain(`<option value="${code}"`);
    }
  });

  test("link înapoi la CRM și numele contului", () => {
    const html = renderCrmOrderList(viewer("operator", "Online"), list({ pages: ["Online"] }));
    expect(html).toContain('<a href="/crm">Înapoi la CRM</a>');
    expect(html).toContain("Cont operator · Operator · pagina Online");
  });
});

describe("fișa comenzii", () => {
  const SECTIONS = ["Comanda", "Clientul", "Produsele", "Istoricul statusurilor", "Conversația", "Apelurile", "Livrarea", "Plata", "Rândul din foaie"];

  test("ownerul vede toate cele 9 secțiuni, în ordinea din plan", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail());
    let last = -1;
    for (const section of SECTIONS) {
      const at = html.search(new RegExp(`<h2[^>]*>${section}</h2>`));
      expect(at, section).toBeGreaterThan(last);
      last = at;
    }
    expect(html).toContain('<html lang="ro">');
    expect(html).toContain('<a href="/crm/comenzi">Înapoi la listă</a>');
  });

  test("secțiunea Comanda: ID intern, ID CRM, data, pagina, sursa, originea, autorul, comentariul", () => {
    const html = renderCrmOrderDetail(
      viewer("owner"),
      detail({ source: "crm_form", createdBy: { type: "operator", id: "u-1", name: "Manager" } }),
    );
    for (const text of [ID_A, "S9101", "2026-11-10 00:00", "2026-11-16 12:00", "Skin Look", "Formular CRM", "Operator", "Manager", "Sună după ora 18"]) {
      expect(html, text).toContain(text);
    }
    const imported = renderCrmOrderDetail(viewer("owner"), detail());
    expect(imported).toContain("Import din foaie");
    expect(imported).toContain("Preluată din foaie (legacy)");
    const ai = renderCrmOrderDetail(viewer("owner"), detail({ source: "F", createdBy: { type: "ai", id: "ai-order-approval", name: null } }));
    expect(ai).toContain("Vânzător AI");
    expect(ai).toContain("ai-order-approval");
    const shopify = renderCrmOrderDetail(viewer("owner"), detail({ source: "shopify", createdBy: { type: "import", id: null, name: null } }));
    expect(shopify).toContain("Shopify");
  });

  test("comanda fără pagină și fără ID CRM", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail({ page: null, crmId: null }));
    expect(html).toContain("fără pagină");
  });

  test("produsele: SKU, denumire, cantitate, preț, suma pe linie și totalul", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail());
    for (const text of ["SD40985", "Crema Avocado", "235.00", "470.00", "SD80939", "Crema dragon", "289.00", "759.00 MDL"]) {
      expect(html, text).toContain(text);
    }
  });

  test("istoricul statusurilor: vechi → nou cu ora, plus statusul din foaie", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail());
    expect(html).toContain("2026-11-16 12:00:00");
    expect(html).toContain("(creată) → pre_order");
    expect(html).toContain("2026-11-16 13:30:15");
    expect(html).toContain("pre_order → on_hold");
    expect(html).toContain("1. Precomanda");
  });

  test("conversația: direcția, ora și textul, în ordinea primită", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail());
    expect(html).toContain("Bună ziua, vreau crema");
    expect(html).toContain("Bună! Câte bucăți doriți?");
    expect(html.indexOf("Bună ziua, vreau crema")).toBeLessThan(html.indexOf("Bună! Câte bucăți doriți?"));
    expect(html).toContain("Primit");
    expect(html).toContain("Trimis");
    expect(html).toContain("2026-11-10 09:01");
    const attachment = renderCrmOrderDetail(viewer("owner"), detail({ conversation: [{ direction: "inbound", at: "2026-11-10 09:00", text: null }] }));
    expect(attachment).toContain("(fără text)");
  });

  test("apelurile, livrarea și plata", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail());
    for (const text of ["Comandă confirmată", "A răspuns", "AWB-123", "handed_to_courier", "handed_over", "PAY-777", "DOC-42", "744.00", "external_code_and_amount"]) {
      expect(html, text).toContain(text);
    }
    expect(html).toContain("Victor");
  });

  test("rândul din foaie: foaia, rândul, ID-ul și starea scrierii", () => {
    const imported = renderCrmOrderDetail(viewer("owner"), detail());
    for (const text of ["CRM Skin", "5165", "S9101", "2026-11-16 12:00"]) expect(imported, text).toContain(text);
    expect(imported).toContain("nu se aplică");

    // Fără rând legat și fără stare de scriere nu se spune „nu se aplică”: nu e știut că vine din foaie.
    const rowsOnly = renderCrmOrderDetail(
      viewer("owner"),
      detail({ sheet: { record: null, writeStatus: null, writeRowNumbers: [7], writeErrorCode: null, writtenAt: null } }),
    );
    expect(rowsOnly).toContain("<dt>Rândul</dt><dd>7</dd>");
    expect(rowsOnly).not.toContain("nu se aplică");

    const written = renderCrmOrderDetail(
      viewer("owner"),
      detail({
        sheet: { record: null, writeStatus: "written", writeRowNumbers: [6954, 6955], writeErrorCode: null, writtenAt: "2026-11-16 12:05" },
      }),
    );
    for (const text of ["written", "6954, 6955", "2026-11-16 12:05", "CRM Skin"]) expect(written, text).toContain(text);

    const failed = renderCrmOrderDetail(
      viewer("owner"),
      detail({
        page: "Online",
        sheet: { record: null, writeStatus: "retry", writeRowNumbers: [], writeErrorCode: "sheet_write_failed:503", writtenAt: null },
      }),
    );
    for (const text of ["retry", "sheet_write_failed:503", "CRM Online"]) expect(failed, text).toContain(text);
  });

  test.each(WITH_PHONE)("rolul %s vede telefonul și conversația", (role) => {
    const html = renderCrmOrderDetail(viewer(role), detail());
    expect(html).toContain(PHONE);
    expect(html).toMatch(/<h2[^>]*>Conversația<\/h2>/);
    expect(html).toContain("Bună ziua, vreau crema");
  });

  test.each(WITHOUT_PHONE)("rolul %s nu vede telefonul și nici conversația, chiar dacă fișa le conține", (role) => {
    const html = renderCrmOrderDetail(viewer(role), detail());
    expect(html).not.toContain(PHONE);
    expect(html).not.toContain("Telefon");
    expect(html).not.toMatch(/<h2[^>]*>Conversația<\/h2>/);
    expect(html).not.toContain("Bună ziua, vreau crema");
    expect(html).not.toContain("Bună! Câte bucăți doriți?");
    // Numele și adresa rămân.
    expect(html).toContain("Ion Popescu");
    expect(html).toContain("Str. Test 1, Chișinău");
  });

  test("plata apare numai cu payment.view (owner, contabilitate); la restul lipsește, chiar dacă fișa o conține", () => {
    for (const role of CRM_ROLES) {
      const html = renderCrmOrderDetail(viewer(role), detail());
      const allowed = role === "owner" || role === "accounting";
      expect(/<h2[^>]*>Plata<\/h2>/.test(html), role).toBe(allowed);
      expect(html.includes("PAY-777"), role).toBe(allowed);
      expect(html.includes("DOC-42"), role).toBe(allowed);
    }
    // Serviciul poate trimite și `null` (fără drept): secțiunea lipsește și la owner.
    const withoutPayments = renderCrmOrderDetail(viewer("owner"), detail({ payments: null }));
    expect(withoutPayments).not.toMatch(/<h2[^>]*>Plata<\/h2>/);
  });

  test("textul conversației cu <script> e scăpat", () => {
    const html = renderCrmOrderDetail(
      viewer("owner"),
      detail({
        conversation: [
          { direction: "inbound", at: "2026-11-10 09:00", text: '<script>alert("x")</script>\nal doilea rând' },
          { direction: "inbound", at: "2026-11-10 09:01", text: "<img src=x onerror=alert(1)>" },
        ],
      }),
    );
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("al doilea rând");
    expect(html.match(/<script/gi)).toBeNull();
  });

  test("orice text din baza de date e scăpat: client, adresă, comentariu, produse, apeluri, livrare, plată, foaie", () => {
    const evil = "<script>alert(1)</script>";
    const html = renderCrmOrderDetail(
      viewer("owner"),
      detail({
        crmId: evil,
        channel: evil,
        source: evil,
        createdBy: { type: evil, id: evil, name: evil },
        comment: evil,
        status: evil,
        legacyStatus: evil,
        customer: { name: evil, phone: evil, address: evil },
        lines: [{ sku: evil, name: evil, quantity: 1, unitPrice: evil, lineTotal: evil }],
        total: evil,
        statusEvents: [{ at: evil, from: evil, to: evil }],
        conversation: [{ direction: "outbound", at: evil, text: evil }],
        tasks: [{ type: evil, status: evil, dueAt: evil, nextStep: evil, result: evil, completedAt: evil, attempts: [{ attemptNumber: 1, startedAt: evil, endedAt: evil, result: evil, nextStep: evil }] }],
        courier: evil,
        delivery: { courier: evil, externalCode: evil, status: evil, handedOverAt: evil, contactResult: evil, nextAttemptAt: evil, comment: evil, events: [{ type: evil, at: evil, attemptNumber: 1, contactResult: evil, nextAttemptAt: evil, comment: evil }] },
        payments: [{ provider: evil, externalPaymentId: evil, sourceDocument: evil, receivedAt: evil, gross: evil, commission: evil, net: evil, status: evil, matchStatus: evil, difference: evil, reasonCode: evil, matchMethod: evil }],
        sheet: { record: { source: evil, crmId: evil, importedAt: evil, rowNumbers: [1] }, writeStatus: evil, writeRowNumbers: [2], writeErrorCode: evil, writtenAt: evil },
      }),
    );
    expect(html.match(/<script/gi)).toBeNull();
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  test("secțiunile goale arată „Fără date încă”", () => {
    const owner = renderCrmOrderDetail(viewer("owner"), emptyDetail());
    // Clientul, produsele, istoricul, conversația, apelurile, livrarea, plata și rândul din foaie.
    expect(count(owner, "Fără date încă")).toBe(8);
    expect(owner).toMatch(/<h2[^>]*>Comanda<\/h2>/);

    // Fără drept, secțiunea nu apare deloc, deci nici „Fără date încă” pentru ea.
    expect(count(renderCrmOrderDetail(viewer("operator", "Skin Look"), emptyDetail()), "Fără date încă")).toBe(7);
    expect(count(renderCrmOrderDetail(viewer("accounting"), emptyDetail()), "Fără date încă")).toBe(7);
    expect(count(renderCrmOrderDetail(viewer("content"), emptyDetail()), "Fără date încă")).toBe(6);
  });

  test("o conversație fără niciun mesaj și o secțiune cu date nu arată „Fără date încă” pentru ea", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail({ conversation: [] }));
    expect(count(html, "Fără date încă")).toBe(1);
    const full = renderCrmOrderDetail(viewer("owner"), detail());
    expect(count(full, "Fără date încă")).toBe(0);
  });

  test("livrarea fără rând în `deliveries` arată curierul din comandă, iar secțiunea nu e goală", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail({ delivery: null, courier: "NP adresa" }));
    expect(html).toContain("NP adresa");
    expect(count(html, "Fără date încă")).toBe(0);
  });

  test("fiecare mesaj al conversației stă în propriul bloc, cu direcția în clasă", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail());
    expect(count(html, 'class="crm-message ')).toBe(2);
    expect(html).toContain('class="crm-message crm-message-inbound"');
    expect(html).toContain('class="crm-message crm-message-outbound"');
  });
});

describe("pagina „negăsit”", () => {
  test("arată mesajul scăpat, drumul înapoi și numele contului", () => {
    const html = renderCrmNotFound(viewer("owner"), "Comanda <x> nu există.");
    expect(html).toContain("Comanda &lt;x&gt; nu există.");
    expect(html).toContain('<a href="/crm/comenzi">Înapoi la listă</a>');
    expect(html).toContain("Cont owner · Proprietar");
    expect(html).toContain('<html lang="ro">');
  });
});
