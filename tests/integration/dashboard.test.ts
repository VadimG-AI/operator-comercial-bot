import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { describe, expect, test, vi } from "vitest";

import { renderDashboard } from "../../src/dashboard/render.js";

const dashboardScript = readFileSync(
  new URL("../../src/dashboard/assets/dashboard.js", import.meta.url),
  "utf8",
);

describe("owner dashboard", () => {
  test("shows only the switches and the replies waiting for approval", () => {
    const html = renderDashboard({
      providerStatus: "connected",
      queuedJobs: 3,
      openOrders: 2,
      openExceptions: 1,
      openAiCost: "0.42 USD",
      sendPulseUtilization: "73%",
      backupAge: "4h",
      switches: {
        AI_RASPUNDE: false,
        AI_INREGISTREAZA_COMENZI: true,
      },
    });

    for (const removed of ["SendPulse", "Coada", "Cost OpenAI", "Vârsta backupului", "Conversații"]) {
      expect(html).not.toContain(removed);
    }
    for (const label of [
      "AI răspunde",
      "AI înregistrează comenzi",
      "Răspunsuri în așteptarea aprobării",
      "Comenzi în așteptarea aprobării",
    ]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('for="switch-ai-raspunde"');
    expect(html).toContain('type="button"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('id="pending-replies"');
    expect(html).toContain('id="pending-orders"');
  });

  test("renders safe operator context as text and preserves manual takeover", async () => {
    type FakeNode = {
      textContent: string;
      children: FakeNode[];
      className: string;
      innerHTML: string;
      type: string;
      disabled: boolean;
      listeners: Record<string, () => void | Promise<void>>;
      append(...nodes: FakeNode[]): void;
      replaceChildren(...nodes: FakeNode[]): void;
      addEventListener(name: string, listener: () => void | Promise<void>): void;
    };

    const innerHTMLWrites: string[] = [];
    const makeNode = (): FakeNode => {
      const node: FakeNode = {
        textContent: "",
        children: [],
        className: "",
        innerHTML: "",
        type: "",
        disabled: false,
        listeners: {},
        append(...nodes) { this.children.push(...nodes); },
        replaceChildren(...nodes) {
          this.children = [...nodes];
          this.textContent = "";
        },
        addEventListener(name, listener) { this.listeners[name] = listener; },
      };
      Object.defineProperty(node, "innerHTML", {
        configurable: true,
        get: () => "",
        set: (value: string) => innerHTMLWrites.push(value),
      });
      return node;
    };

    const target = makeNode();
    const providerText = 'Vreau produsul <img src=x onerror="window.__providerInjected = true">';
    const rows = [{
      id: "handoff-1",
      conversationId: "conversation-1",
      conversationReference: "conv-1234",
      customer: "Ana Popescu",
      latestInboundText: providerText,
      productName: "Produs aprobat",
      acceptedOfferTotal: 560.5,
      quantity: 3,
      deliverySummary: "curier · Transnistria",
      reasonLabel: "Întrebare sensibilă",
      recommendedActionLabel: "Verifică întrebarea sensibilă",
      status: "Deschisă",
      createdAt: "2026-11-10T10:00:00.000Z",
      phone: "+37369123456",
      address: "str. Stefan cel Mare 10",
      sku: "SD40985",
      rawPayload: "RAW_PROVIDER_PAYLOAD_PRIVATE",
      token: "TOKEN_PRIVATE",
      reasoning: "MODEL_REASONING_PRIVATE",
    }];
    const fetchCalls: Array<{ url: string; init?: { method?: string; body?: string } }> = [];

    runInNewContext(dashboardScript, {
      document: {
        querySelector(selector: string) {
          return selector === "#operator-handoffs" ? target : null;
        },
        querySelectorAll() { return []; },
        createElement: makeNode,
      },
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        fetchCalls.push(init === undefined ? { url } : { url, init });
        if (url === "/auth/csrf") {
          return { ok: true, json: async () => ({ csrfToken: "csrf-test" }) };
        }
        if (url === "/api/conversations/conversation-1/takeover") {
          return { ok: true, json: async () => ({ status: "taken_over" }) };
        }
        return { ok: true, json: async () => url === "/api/operator-handoffs" ? rows : [] };
      },
      setInterval() {},
      window: { alert() {} },
    });

    await vi.waitFor(() => expect(target.children).toHaveLength(1));
    const card = target.children[0]!;
    const cardText = (node: FakeNode): string =>
      node.textContent + node.children.map(cardText).join(" ");
    const rendered = cardText(card);
    expect(card.children[0]?.textContent).toBe("Conversația Ana Popescu");
    for (const visibleValue of [
      providerText,
      "Produs aprobat",
      "560",
      "MDL",
      "3",
      "curier · Transnistria",
      "Întrebare sensibilă",
      "Verifică întrebarea sensibilă",
      "Deschisă",
      "Preia manual",
    ]) {
      expect(rendered).toContain(visibleValue);
    }
    for (const privateValue of [
      "+37369123456",
      "str. Stefan cel Mare 10",
      "SD40985",
      "RAW_PROVIDER_PAYLOAD_PRIVATE",
      "TOKEN_PRIVATE",
      "MODEL_REASONING_PRIVATE",
    ]) {
      expect(rendered).not.toContain(privateValue);
    }
    expect(innerHTMLWrites).toEqual([]);

    const takeover = card.children.find((node) => node.textContent === "Preia manual");
    expect(takeover).toBeDefined();
    await takeover?.listeners.click?.();
    expect(fetchCalls).toContainEqual({
      url: "/api/conversations/conversation-1/takeover",
      init: expect.objectContaining({ method: "POST", body: "{}" }),
    });
    expect(innerHTMLWrites).toEqual([]);
  });
});
