import { Script, createContext } from "node:vm";

import { describe, expect, test } from "vitest";

import type {
  OrderDetailView,
  OrderListFilters,
  OrderListResult,
  OrderListRow,
  OrderStatusActionView,
  OrderStatusSyncView,
} from "../../src/crm/crmOrderQueries.js";
import { STATUS_ACTIONS, STATUS_ACTION_DEFINITIONS, type StatusAction } from "../../src/crm/orderStatusActions.js";
import { CRM_ROLES, type CrmRole } from "../../src/crm/permissions.js";
import { CRM_ORDER_STATUS_SCRIPT } from "../../src/dashboard/crmOrderStatusScript.js";
import { renderCrmOrderDetail, renderCrmOrderList, type CrmPageUser } from "../../src/dashboard/crmPages.js";

const NO_FILTERS: OrderListFilters = { from: null, to: null, page: null, status: null, source: null, courier: null, q: null };
const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "33333333-3333-4333-8333-333333333333";

const viewer = (role: CrmRole, page: "Skin Look" | "Online" | null = null): CrmPageUser => ({
  displayName: `Cont ${role}`,
  role,
  page: role === "operator" ? (page ?? "Skin Look") : null,
});

const action = (name: StatusAction): OrderStatusActionView => ({
  action: name,
  label: STATUS_ACTION_DEFINITIONS[name].label,
  confirm: STATUS_ACTION_DEFINITIONS[name].confirm,
});
const ALL_ACTIONS: OrderStatusActionView[] = STATUS_ACTIONS.map(action);

function row(overrides: Partial<OrderListRow> = {}): OrderListRow {
  return {
    id: ID_A,
    date: "2026-11-10 09:30",
    crmId: "S9101",
    source: "F",
    customerName: "Ion Popescu",
    phone: "069123456",
    products: "Crema Avocado ×2",
    total: "470.00",
    currency: "MDL",
    status: "1. Precomanda",
    courier: "Victor",
    page: "Skin Look",
    statuses: { order: "Precomandă", delivery: "Nepredată", payment: "—" },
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
    showPayment: true,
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
    comment: null,
    status: "pre_order",
    legacyStatus: "1. Precomanda",
    customer: { name: "Ion Popescu", phone: "069123456", address: "Str. Test 1" },
    lines: [],
    total: "470.00",
    currency: "MDL",
    statusEvents: [],
    conversation: [],
    tasks: [],
    courier: null,
    delivery: null,
    payments: [],
    sheet: { record: null, writeStatus: null, writeRowNumbers: [], writeErrorCode: null, writtenAt: null },
    statuses: { order: "Precomandă", delivery: "Nepredată", payment: "—" },
    statusActions: ALL_ACTIONS,
    statusSync: null,
    ...overrides,
  };
}

const sync = (overrides: Partial<OrderStatusSyncView> = {}): OrderStatusSyncView => ({
  state: "pending",
  fromStatus: "1. Precomanda",
  toStatus: "16. In asteptare",
  sheetStatus: null,
  attempts: 0,
  updatedAt: "2026-11-16 12:05:00",
  ...overrides,
});

const buttonsIn = (html: string): string[] => [...html.matchAll(/<button[^>]*data-action="([a-z_]+)"[^>]*>/g)].map((match) => match[1]!);

describe("lista: cele trei statusuri derivate ca coloane", () => {
  test("coloanele comandă și livrare pentru toți; plata numai cu `payment.view`", () => {
    const owner = renderCrmOrderList(viewer("owner"), list({ rows: [row({ statuses: { order: "Confirmată", delivery: "Predată curierului", payment: "Încasată" } })] }));
    for (const header of ["Status comandă", "Status livrare", "Status plată"]) expect(owner, header).toMatch(new RegExp(`<th[^>]*>${header}</th>`));
    for (const cell of ["Confirmată", "Predată curierului", "Încasată"]) expect(owner, cell).toContain(`<td>${cell}</td>`);
    // Statusul din foaie rămâne coloana de până acum.
    expect(owner).toMatch(/<th[^>]*>Status<\/th>/);
    expect(owner).toContain("<td>1. Precomanda</td>");

    const accounting = renderCrmOrderList(viewer("accounting"), list({ showPhone: false }));
    expect(accounting).toMatch(/<th[^>]*>Status plată<\/th>/);
  });

  test.each(CRM_ROLES.filter((role) => role !== "owner" && role !== "accounting"))(
    "rolul %s nu vede coloana plății și nici valorile ei, chiar dacă lista le conține",
    (role) => {
      const html = renderCrmOrderList(
        viewer(role),
        list({ pages: role === "operator" ? ["Skin Look"] : ["Skin Look", "Online"], rows: [row({ statuses: { order: "Confirmată", delivery: "Predată curierului", payment: "Încasată" } })] }),
      );
      expect(html, role).not.toMatch(/<th[^>]*>Status plată<\/th>/);
      expect(html, role).not.toContain("Încasată");
      expect(html, role).toMatch(/<th[^>]*>Status comandă<\/th>/);
      expect(html, role).toMatch(/<th[^>]*>Status livrare<\/th>/);
    },
  );

  test("fără `showPayment` din serviciu coloana nu apare nici la owner; o plată lipsă arată „—”", () => {
    const hidden = renderCrmOrderList(viewer("owner"), list({ showPayment: false, rows: [row({ statuses: { order: "Anulată", delivery: "Nepredată", payment: null } })] }));
    expect(hidden).not.toMatch(/<th[^>]*>Status plată<\/th>/);
    const blank = renderCrmOrderList(viewer("owner"), list({ rows: [row({ statuses: { order: "Anulată", delivery: "Nepredată", payment: null } })] }));
    expect(blank).toMatch(/<th[^>]*>Status plată<\/th>/);
    expect(blank).toContain("<td>—</td>");
  });

  test("textul statusurilor e scăpat", () => {
    const evil = '<script>alert("x")</script>';
    const html = renderCrmOrderList(viewer("owner"), list({ rows: [row({ statuses: { order: evil, delivery: evil, payment: evil } })] }));
    expect(html.match(/<script/gi)).toBeNull();
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
  });
});

describe("fișa: secțiunea „Status”", () => {
  test("e după „Comanda” și înainte de „Clientul”, cu cele trei statusuri", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail({ statuses: { order: "Confirmată", delivery: "Predată curierului", payment: "Încasată" } }));
    const at = (title: string): number => html.search(new RegExp(`<h2[^>]*>${title}</h2>`));
    expect(at("Comanda")).toBeGreaterThan(-1);
    expect(at("Status")).toBeGreaterThan(at("Comanda"));
    expect(at("Clientul")).toBeGreaterThan(at("Status"));
    expect(html).toContain("<dt>Comanda</dt><dd>Confirmată</dd>");
    expect(html).toContain("<dt>Livrarea</dt><dd>Predată curierului</dd>");
    expect(html).toContain("<dt>Plata</dt><dd>Încasată</dd>");
  });

  test("plata se arată numai cu `payment.view` (owner, contabilitate), chiar dacă fișa o conține", () => {
    for (const role of CRM_ROLES) {
      const html = renderCrmOrderDetail(viewer(role), detail({ statuses: { order: "Confirmată", delivery: "Predată curierului", payment: "Încasată" } }));
      const allowed = role === "owner" || role === "accounting";
      expect(html.includes("<dt>Plata</dt>"), role).toBe(allowed);
      expect(html.includes("Încasată"), role).toBe(allowed);
      expect(html.includes("<dt>Livrarea</dt>"), role).toBe(true);
    }
    expect(renderCrmOrderDetail(viewer("owner"), detail({ statuses: { order: "Anulată", delivery: "Nepredată", payment: null } }))).not.toContain("<dt>Plata</dt>");
  });

  test.each([
    ["written", sync({ state: "written" }), "Scris în foaie"],
    ["pending", sync({ state: "pending" }), "Se scrie în foaie"],
    ["writing", sync({ state: "writing" }), "Se scrie în foaie"],
    ["needs_operator", sync({ state: "needs_operator" }), "Necesită operator"],
    ["conflict", sync({ state: "conflict", sheetStatus: "3. Livrat" }), "Conflict cu foaia: Statusul din foaie (3. Livrat) diferă de cel din CRM (16. In asteptare)"],
    ["conflict cu celulă goală", sync({ state: "conflict", sheetStatus: "" }), "Conflict cu foaia: Statusul din foaie (gol) diferă de cel din CRM (16. In asteptare)"],
  ])("starea sincronizării: %s", (_name, statusSync, text) => {
    const html = renderCrmOrderDetail(viewer("owner"), detail({ statusSync }));
    expect(html).toContain(`<dt>Sincronizare cu foaia</dt><dd>${text}</dd>`);
  });

  test("fără rând în coadă nu apare nicio stare de sincronizare", () => {
    expect(renderCrmOrderDetail(viewer("owner"), detail({ statusSync: null }))).not.toContain("Sincronizare cu foaia");
  });

  test("starea sincronizării o văd toate conturile care văd fișa (nu e date personale)", () => {
    for (const role of CRM_ROLES) {
      const html = renderCrmOrderDetail(viewer(role), detail({ statusSync: sync({ state: "written" }) }));
      expect(html, role).toContain("Scris în foaie");
    }
  });

  test("textul din baza de date e scăpat: statusul din foaie al conflictului și statusurile derivate", () => {
    const evil = '<img src=x onerror="alert(1)">';
    const html = renderCrmOrderDetail(
      viewer("owner"),
      detail({ statuses: { order: evil, delivery: evil, payment: evil }, statusSync: sync({ state: "conflict", sheetStatus: evil, toStatus: evil }) }),
    );
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  test("secțiunea apare mereu, chiar fără butoane și fără sincronizare, și are conținut propriu (nu „Fără date încă”)", () => {
    const html = renderCrmOrderDetail(viewer("content"), detail({ statusActions: [], statusSync: null }));
    const section = html.slice(html.indexOf('<section aria-labelledby="sec-statuses">'), html.indexOf("</section>", html.indexOf('<section aria-labelledby="sec-statuses">')));
    expect(section).toMatch(/<h2[^>]*>Status<\/h2>/);
    expect(section).toContain("<dt>Comanda</dt><dd>Precomandă</dd>");
    expect(section).not.toContain("Fără date încă");
  });
});

describe("fișa: butoanele de status", () => {
  test("fiecare buton din `statusActions` pe care contul îl are, cu confirmare numai pentru cele patru din plan", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail());
    expect(buttonsIn(html)).toEqual([...STATUS_ACTIONS]);
    for (const name of STATUS_ACTIONS) {
      const definition = STATUS_ACTION_DEFINITIONS[name];
      expect(html, name).toContain(`data-action="${name}" data-label="${definition.label}" data-confirm="${definition.confirm ? "1" : "0"}">${definition.label}</button>`);
    }
    const confirmed = STATUS_ACTIONS.filter((name) => STATUS_ACTION_DEFINITIONS[name].confirm).sort();
    expect(confirmed).toEqual(["cancel", "exchange_returned", "handover", "returned_physically"]);
  });

  test("numai acțiunile primite de la serviciu: o listă mai mică dă mai puține butoane", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail({ statusActions: [action("no_answer"), action("cancel")] }));
    expect(buttonsIn(html)).toEqual(["no_answer", "cancel"]);
  });

  test("rolul nu primește butoane pe care nu are dreptul să le facă, chiar dacă fișa le conține", () => {
    const expected: Record<CrmRole, StatusAction[]> = {
      owner: [...STATUS_ACTIONS],
      operator: ["on_hold", "call_again", "no_answer", "cancel"],
      caller: ["on_hold", "call_again", "no_answer", "cancel"],
      logistics: ["handover", "returned_physically", "exchange_returned"],
      content: [],
      accounting: [],
    };
    for (const role of CRM_ROLES) expect(buttonsIn(renderCrmOrderDetail(viewer(role), detail())), role).toEqual(expected[role]);
  });

  test("operatorul nu primește butoane pe comanda de pe pagina celuilalt, nici pe una fără pagină", () => {
    expect(buttonsIn(renderCrmOrderDetail(viewer("operator", "Online"), detail({ page: "Skin Look" })))).toEqual([]);
    expect(buttonsIn(renderCrmOrderDetail(viewer("operator", "Skin Look"), detail({ page: null })))).toEqual([]);
    expect(buttonsIn(renderCrmOrderDetail(viewer("caller"), detail({ page: null })))).toEqual([]);
    expect(buttonsIn(renderCrmOrderDetail(viewer("owner"), detail({ page: null })))).toEqual([...STATUS_ACTIONS]);
  });

  test("fără butoane nu există nici scriptul, nici zona de rezultat; cu butoane, scriptul apare o singură dată", () => {
    const none = renderCrmOrderDetail(viewer("content"), detail());
    expect(none).not.toContain("<script>");
    expect(none).not.toContain('id="status-actions"');
    expect(none).not.toContain('id="status-result"');
    const some = renderCrmOrderDetail(viewer("owner"), detail());
    expect(some.match(/<script>/g)).toHaveLength(1);
    expect(some.match(/<\/script>/g)).toHaveLength(1);
    expect(some).toContain(`id="status-actions"`);
    expect(some).toContain(`data-order-id="${ID_A}"`);
    expect(some).toContain('id="status-result"');
  });

  test("ID-ul comenzii și etichetele din atribute sunt scăpate", () => {
    const html = renderCrmOrderDetail(viewer("owner"), detail({ id: '"><script>x</script>', statusActions: [{ action: "cancel", label: 'A"nulată', confirm: true }] }));
    expect(html).not.toContain('"><script>x');
    expect(html).toContain("data-order-id=\"&quot;&gt;&lt;script&gt;x&lt;/script&gt;\"");
  });
});

describe("scriptul butoanelor", () => {
  test("e JavaScript valid, nu poate închide eticheta <script> și nu pune date de la server ca HTML", () => {
    expect(() => new Script(CRM_ORDER_STATUS_SCRIPT)).not.toThrow();
    expect(CRM_ORDER_STATUS_SCRIPT.toLowerCase()).not.toContain("</script");
    expect(CRM_ORDER_STATUS_SCRIPT).not.toContain("<!--");
    expect(CRM_ORDER_STATUS_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
  });

  test("trimite exact câmpurile pe care le așteaptă serverul, cu CSRF", () => {
    for (const text of ["idempotencyKey", "action", "/auth/csrf", "x-csrf-token", "/crm/api/comenzi/", "/status", "data-confirm", "confirm("]) {
      expect(CRM_ORDER_STATUS_SCRIPT, text).toContain(text);
    }
  });

  /** DOM minimal: destul cât să ruleze scriptul, să vadă butoanele și să urmărească cererile. */
  function runScript(options: { responses: Array<{ ok?: boolean; status?: number; json?: unknown } | "network-error">; confirmAnswer?: boolean }) {
    class FakeElement {
      readonly children: FakeElement[] = [];
      readonly listeners = new Map<string, () => void>();
      readonly attributes = new Map<string, string>();
      className = "";
      disabled = false;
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
      querySelectorAll(): FakeElement[] {
        return buttons;
      }
    }
    const button = (name: string, confirm: boolean): FakeElement => {
      const element = new FakeElement("button");
      element.attributes.set("data-action", name);
      element.attributes.set("data-label", name.toUpperCase());
      element.attributes.set("data-confirm", confirm ? "1" : "0");
      return element;
    };
    const buttons = [button("on_hold", false), button("cancel", true)];
    const box = new FakeElement("div");
    box.attributes.set("data-order-id", ID_A);
    const result = new FakeElement("div");
    const requests: Array<{ url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }> = [];
    const confirms: string[] = [];
    const reloads: number[] = [];
    const queue = [...options.responses];
    const context = createContext({
      document: {
        getElementById: (id: string) => (id === "status-actions" ? box : id === "status-result" ? result : null),
        createElement: (tag: string) => new FakeElement(tag),
      },
      window: {
        crypto: { randomUUID: () => `cheie-${requests.length}` },
        confirm: (message: string) => {
          confirms.push(message);
          return options.confirmAnswer ?? true;
        },
        location: { reload: () => reloads.push(1) },
      },
      fetch: async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
        requests.push({ url, ...(init === undefined ? {} : { init }) });
        const next = queue.shift();
        if (next === undefined || next === "network-error") throw new Error("rețea");
        return { ok: next.ok ?? true, status: next.status ?? 200, json: async () => next.json ?? {} };
      },
      setTimeout: (work: () => void) => {
        work();
        return 0;
      },
      encodeURIComponent,
      JSON,
    });
    new Script(CRM_ORDER_STATUS_SCRIPT).runInContext(context);
    const click = async (index: number): Promise<void> => {
      buttons[index]!.listeners.get("click")?.();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    };
    const message = (): string => result.children.map((child) => child.textContent).join(" ");
    return { buttons, result, requests, confirms, reloads, click, message };
  }

  test("o acțiune fără confirmare: cere token CSRF, apoi trimite {action, idempotencyKey}; după succes arată mesajul și reîncarcă pagina", async () => {
    const run = runScript({
      responses: [
        { json: { csrfToken: "token-1" } },
        { status: 200, json: { status: "changed", message: "Statusul a fost schimbat în „În așteptare”." } },
      ],
    });

    await run.click(0);

    expect(run.confirms).toEqual([]);
    expect(run.requests.map((request) => request.url)).toEqual(["/auth/csrf", `/crm/api/comenzi/${ID_A}/status`]);
    const post = run.requests[1]!.init!;
    expect(post.method).toBe("POST");
    expect(post.headers).toMatchObject({ "content-type": "application/json", "x-csrf-token": "token-1" });
    expect(JSON.parse(post.body!)).toEqual({ action: "on_hold", idempotencyKey: expect.stringMatching(/^cheie-/) });
    expect(run.message()).toContain("Statusul a fost schimbat în „În așteptare”.");
    expect(run.result.className).toContain("crm-result-ok");
    expect(run.reloads).toEqual([1]);
  });

  test("o acțiune cu confirmare cere `confirm()`; dacă omul refuză, nu pleacă nicio cerere", async () => {
    const declined = runScript({ responses: [], confirmAnswer: false });
    await declined.click(1);
    expect(declined.confirms).toHaveLength(1);
    expect(declined.confirms[0]).toContain("CANCEL");
    expect(declined.requests).toEqual([]);

    const accepted = runScript({ responses: [{ json: { csrfToken: "t" } }, { status: 200, json: { message: "ok" } }], confirmAnswer: true });
    await accepted.click(1);
    expect(accepted.confirms).toHaveLength(1);
    expect(accepted.requests).toHaveLength(2);
    expect(JSON.parse(accepted.requests[1]!.init!.body!)).toMatchObject({ action: "cancel" });
  });

  test("refuzurile serverului se arată cu mesajul lui, fără reîncărcare, iar butoanele se reactivează", async () => {
    const run = runScript({
      responses: [{ json: { csrfToken: "t" } }, { status: 409, json: { status: "refused", reason: "same_status", message: "Comanda este deja în statusul „X”." } }],
    });
    await run.click(0);
    expect(run.message()).toContain("Comanda este deja în statusul „X”.");
    expect(run.result.className).toContain("crm-result-warn");
    expect(run.reloads).toEqual([]);
    expect(run.buttons.every((candidate) => candidate.disabled === false)).toBe(true);
  });

  test.each([
    [401, "Sesiunea a expirat"],
    [403, "Nu ai dreptul"],
    [404, "Comanda nu a fost găsită"],
    [500, "eroare 500"],
  ])("răspunsul %i are un mesaj în română", async (status, text) => {
    const run = runScript({ responses: [{ json: { csrfToken: "t" } }, { status, json: {} }] });
    await run.click(0);
    expect(run.message()).toContain(text);
    expect(run.result.className).toContain("crm-result-error");
  });

  test("la o eroare de rețea cheia rămâne aceeași la a doua încercare (schimbarea nu se dublează); după un răspuns se schimbă", async () => {
    const run = runScript({
      responses: ["network-error", { json: { csrfToken: "t" } }, { status: 409, json: { message: "refuz" } }, { json: { csrfToken: "t" } }, { status: 409, json: { message: "refuz" } }],
    });
    await run.click(0);
    expect(run.message()).toContain("Verifică conexiunea");
    await run.click(0);
    const firstBody = JSON.parse(run.requests[2]!.init!.body!) as { idempotencyKey: string };
    await run.click(0);
    const secondBody = JSON.parse(run.requests[4]!.init!.body!) as { idempotencyKey: string };
    expect(firstBody.idempotencyKey).toMatch(/^cheie-/);
    // După răspunsul definitiv (409) următoarea cerere primește altă cheie.
    expect(secondBody.idempotencyKey).not.toBe(firstBody.idempotencyKey);
  });

  test("un al doilea click cât timp cererea e în curs nu trimite nimic", async () => {
    const run = runScript({ responses: [{ json: { csrfToken: "t" } }, { status: 200, json: { message: "ok" } }] });
    run.buttons[0]!.listeners.get("click")?.();
    run.buttons[0]!.listeners.get("click")?.();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(run.requests.filter((request) => request.url === "/auth/csrf")).toHaveLength(1);
  });
});
