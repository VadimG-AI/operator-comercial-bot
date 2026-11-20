import { Script, createContext } from "node:vm";

import { describe, expect, test } from "vitest";

import { CRM_COURIER_CHOICES, CRM_ORDER_SOURCES } from "../../src/crm/crmFormConstants.js";
import { CRM_ROLES } from "../../src/crm/permissions.js";
import { CRM_ORDER_FORM_SCRIPT } from "../../src/dashboard/crmOrderFormScript.js";
import {
  CRM_ROLE_LABELS,
  escapeHtml,
  renderCrmForbidden,
  renderCrmHome,
  renderCrmOrderForm,
} from "../../src/dashboard/crmPages.js";

const operator = { displayName: "Manager", role: "operator", page: "Skin Look" } as const;
const owner = { displayName: "Owner", role: "owner", page: null } as const;

describe("formularul „Comandă nouă”", () => {
  test("operatorul vede pagina lui ca text, fără selector", () => {
    const html = renderCrmOrderForm(operator, ["Skin Look"]);
    expect(html).not.toContain('id="page"');
    expect(html).toContain("Pagina CRM: <strong>Skin Look</strong>");
    expect(html).toContain("Manager · Operator · pagina Skin Look");
  });

  test("apelurile (Operator) au sursa „O” preselectată; celelalte roluri prima sursă din listă", () => {
    const caller = renderCrmOrderForm({ displayName: "Operator", role: "caller", page: null }, ["Skin Look", "Online"]);
    expect(caller).toMatch(/<option value="O" selected>/);
    expect(caller).toContain('data-default="O"');
    expect(caller.match(/ selected>/g)?.length).toBe(1);
    const op = renderCrmOrderForm(operator, ["Skin Look"]);
    expect(op).not.toMatch(/<option value="O" selected>/);
    expect(op).toContain(`data-default="${CRM_ORDER_SOURCES[0]?.code}"`);
  });

  test("rolurile cu ambele pagini primesc selectorul de pagină, cu ambele valori", () => {
    const html = renderCrmOrderForm(owner, ["Skin Look", "Online"]);
    expect(html).toContain('<select id="page" name="page">');
    expect(html).toContain('<option value="Skin Look">Skin Look</option>');
    expect(html).toContain('<option value="Online">Online</option>');
    expect(html).toContain("Owner · Proprietar");
  });

  test("conține telefonul primul, datele clientului, curierii și sursele din liste, produsele, totalul și butonul", () => {
    const html = renderCrmOrderForm(owner, ["Skin Look", "Online"]);
    expect(html.indexOf('id="phone"')).toBeGreaterThan(-1);
    expect(html.indexOf('id="phone"')).toBeLessThan(html.indexOf('id="name"'));
    expect(html.indexOf('id="name"')).toBeLessThan(html.indexOf('id="product-search"'));
    for (const courier of CRM_COURIER_CHOICES) expect(html).toContain(`<option value="${courier}">${courier}</option>`);
    for (const { code, label } of CRM_ORDER_SOURCES) {
      expect(html).toContain(`<option value="${code}">${label === "" ? code : `${code} — ${label}`}</option>`);
    }
    expect(html).toContain('id="total"');
    expect(html).toContain('id="save" type="submit">Salvează</button>');
    expect(html).toContain('<html lang="ro">');
    expect(html).toContain('href="/assets/dashboard.css"');
  });

  test("numele contului se scapă: nu poate injecta HTML", () => {
    const html = renderCrmOrderForm({ displayName: '<img src=x onerror="alert(1)">', role: "owner", page: null }, ["Skin Look"]);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });

  test("scriptul inline e JavaScript valid și nu poate închide eticheta <script>", () => {
    expect(() => new Script(CRM_ORDER_FORM_SCRIPT)).not.toThrow();
    expect(CRM_ORDER_FORM_SCRIPT.toLowerCase()).not.toContain("</script");
    expect(CRM_ORDER_FORM_SCRIPT).not.toContain("<!--");
    const html = renderCrmOrderForm(owner, ["Skin Look"]);
    expect(html.match(/<script>/g)).toHaveLength(1);
    expect(html.match(/<\/script>/g)).toHaveLength(1);
  });

  test("scriptul pune datele de la server în pagină numai cu textContent, nu ca HTML", () => {
    expect(CRM_ORDER_FORM_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
  });

  test("ultimele comenzi ale clientului sunt link-uri spre fișa comenzii, făcute cu textContent și href", async () => {
    // DOM minimal: destul cât să ruleze scriptul și să se vadă ce elemente construiește.
    class FakeElement {
      readonly children: FakeElement[] = [];
      readonly listeners = new Map<string, () => void>();
      readonly attributes = new Map<string, string>();
      className = "";
      href = "";
      target = "";
      rel = "";
      value = "";
      type = "";
      hidden = false;
      disabled = false;
      selectedIndex = 0;
      options: Array<{ value: string }> = [{ value: "" }];
      private text = "";
      constructor(readonly tag: string) {}
      get textContent(): string {
        return this.text;
      }
      set textContent(value: string) {
        this.text = value;
        this.children.length = 0;
      }
      appendChild(child: FakeElement): FakeElement {
        this.children.push(child);
        return child;
      }
      addEventListener(type: string, listener: () => void): void {
        this.listeners.set(type, listener);
      }
      setAttribute(name: string, value: string): void {
        this.attributes.set(name, value);
      }
      getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
      }
    }
    const elements = new Map<string, FakeElement>();
    const byId = (id: string): FakeElement => {
      const existing = elements.get(id);
      if (existing !== undefined) return existing;
      const created = new FakeElement("div");
      elements.set(id, created);
      return created;
    };
    const customers = {
      customer: { name: "Ion Popescu", phone: "37369123456" },
      orders: [
        { id: "11111111-1111-4111-8111-111111111111", date: "2026-11-12", crmId: "S9101", page: "Skin Look", products: "Crema Avocado ×2", total: "470.00", status: "1. Precomanda" },
        { date: "2026-11-10", crmId: null, page: "Online", products: "", total: "100.00", status: "pre_order" },
      ],
    };
    const context = createContext({
      document: { getElementById: byId, createElement: (tag: string) => new FakeElement(tag), createTextNode: (text: string) => ({ text }) },
      window: { crypto: { randomUUID: () => "cheie-de-test" } },
      fetch: async () => ({ status: 200, json: async () => customers }),
      setTimeout: (work: () => void) => {
        work();
        return 0;
      },
      clearTimeout: () => undefined,
      encodeURIComponent,
    });
    new Script(CRM_ORDER_FORM_SCRIPT).runInContext(context);

    byId("phone").value = "069123456";
    byId("phone").listeners.get("input")?.();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const list = byId("customer-result").children.find((child) => child.tag === "ul");
    expect(list?.children).toHaveLength(2);
    const [linked, plain] = list!.children;
    const anchor = linked!.children[0]!;
    expect(anchor.tag).toBe("a");
    expect(anchor.href).toBe("/crm/comenzi/11111111-1111-4111-8111-111111111111");
    expect(anchor.textContent).toBe("2026-11-12 · S9101 · Skin Look · Crema Avocado ×2 · 470.00 MDL · 1. Precomanda");
    expect(anchor.target).toBe("_blank");
    expect(anchor.rel).toBe("noopener");
    // Fără ID intern în răspuns, rândul rămâne text simplu.
    expect(plain!.children).toHaveLength(0);
    expect(plain!.textContent).toBe("2026-11-10 · Online · 100.00 MDL · pre_order");
  });

  test("scriptul trimite exact câmpurile pe care le așteaptă serverul", () => {
    for (const field of ["idempotencyKey", "phone", "name", "address", "courier", "source", "comment", "lines", "sku", "quantity", "price", "priceReason"]) {
      expect(CRM_ORDER_FORM_SCRIPT, field).toContain(field);
    }
    for (const url of ["/crm/api/clienti?telefon=", "/crm/api/produse?q=", "/crm/api/comenzi", "/auth/csrf"]) {
      expect(CRM_ORDER_FORM_SCRIPT, url).toContain(url);
    }
    expect(CRM_ORDER_FORM_SCRIPT).toContain("x-csrf-token");
  });
});

describe("pagina de start CRM", () => {
  test("arată numele, rolul și link-ul „Comandă nouă” când contul poate crea comenzi", () => {
    const html = renderCrmHome(operator, { canCreateOrder: true });
    expect(html).toContain("Manager · Operator · pagina Skin Look");
    expect(html).toContain('<a href="/crm/comanda-noua">Comandă nouă</a>');
  });

  test("fără dreptul de a crea comenzi nu apare link-ul", () => {
    const html = renderCrmHome({ displayName: "Doina", role: "content", page: null }, { canCreateOrder: false });
    expect(html).toContain("Doina · Conținut");
    expect(html).not.toContain("/crm/comanda-noua");
  });

  test("link-ul „Comenzi” apare pentru conturile cu dreptul de a vedea comenzile, pe lângă „Comandă nouă”", () => {
    const both = renderCrmHome(operator, { canCreateOrder: true, canViewOrders: true });
    expect(both).toContain('<a href="/crm/comenzi">Comenzi</a>');
    expect(both).toContain('<a href="/crm/comanda-noua">Comandă nouă</a>');
    const readOnly = renderCrmHome({ displayName: "Doina", role: "content", page: null }, { canCreateOrder: false, canViewOrders: true });
    expect(readOnly).toContain('<a href="/crm/comenzi">Comenzi</a>');
    expect(readOnly).not.toContain("/crm/comanda-noua");
    expect(readOnly).not.toContain("nu are acțiuni disponibile");
  });

  test("fără niciun drept nu apare niciun link, ci mesajul că nu sunt acțiuni", () => {
    const html = renderCrmHome({ displayName: "Cont", role: "content", page: null }, { canCreateOrder: false, canViewOrders: false });
    expect(html).not.toContain("/crm/comenzi");
    expect(html).not.toContain("/crm/comanda-noua");
    expect(html).toContain("Contul tău nu are acțiuni disponibile");
    // Fără opțiunea nouă (apelul de la pasul 3) lista nu se oferă.
    expect(renderCrmHome(operator, { canCreateOrder: true })).not.toContain("/crm/comenzi");
  });

  test("fiecare rol are o etichetă în română", () => {
    for (const role of CRM_ROLES) expect(CRM_ROLE_LABELS[role], role).toMatch(/\S/);
    expect(new Set(Object.values(CRM_ROLE_LABELS)).size).toBe(CRM_ROLES.length);
  });

  test("pagina de refuz arată mesajul, scăpat, și drumul înapoi", () => {
    const html = renderCrmForbidden(operator, "Nu ai <dreptul>.");
    expect(html).toContain("Nu ai &lt;dreptul&gt;.");
    expect(html).toContain('<a href="/crm">Înapoi la CRM</a>');
  });
});
