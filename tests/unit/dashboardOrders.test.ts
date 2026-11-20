import { runInNewContext } from "node:vm";
import { expect, test, vi } from "vitest";

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

type FakeNode = {
  textContent: string;
  children: FakeNode[];
  className: string;
  value: string;
  disabled: boolean;
  type: string;
  listeners: Record<string, () => unknown>;
  append(...nodes: FakeNode[]): void;
  replaceChildren(...nodes: FakeNode[]): void;
  addEventListener(name: string, listener: () => unknown): void;
};

function node(): FakeNode {
  return {
    textContent: "",
    children: [],
    className: "",
    value: "",
    disabled: false,
    type: "",
    listeners: {},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = [...nodes]; this.textContent = ""; },
    addEventListener(name, listener) { this.listeners[name] = listener; },
  };
}

test("pending order card shows exact amount and approves through owner endpoint", async () => {
  const script = readFileSync(resolve(process.cwd(), "src/dashboard/assets/dashboard.js"), "utf8");
  const pendingOrders = node();
  const calls: Array<{ url: string; init?: { method?: string; headers?: Record<string, string> } }> = [];
  runInNewContext(script, {
    document: {
      querySelector: (selector: string) => selector === "#pending-orders" ? pendingOrders : null,
      querySelectorAll: () => [],
      createElement: () => node(),
    },
    fetch: async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
      calls.push({ url, ...(init === undefined ? {} : { init }) });
      if (url === "/api/orders/pending") {
        return {
          ok: true,
          status: 200,
          json: async () => [{
            id: "order-1",
            customerName: "Ana Popescu",
            phone: "060000000",
            address: "Chișinău, str. Decebal 10",
            productName: "Produs aprobat",
            sku: "SKU-1",
            quantity: 3,
            unitPrice: 186.67,
            offerTotal: 560,
            createdAt: "2026-11-06T12:00:00.000Z",
          }],
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => url === "/auth/csrf" ? { csrfToken: "csrf-test" } : { status: "approved" },
      };
    },
    setInterval() {},
    window: { alert: vi.fn() },
  });

  await vi.waitFor(() => expect(pendingOrders.children).toHaveLength(1));
  const text = (current: FakeNode): string =>
    current.textContent + current.children.map(text).join("");
  expect(text(pendingOrders)).toContain("Ana Popescu");
  expect(text(pendingOrders)).toContain("560");
  expect(text(pendingOrders)).toContain("Aprobă și înregistrează");

  const approve = pendingOrders.children[0]?.children.find(
    (child) => child.textContent === "Aprobă și înregistrează",
  );
  expect(approve).toBeDefined();
  await approve!.listeners.click!();
  expect(calls.some((call) => call.url === "/api/orders/order-1/approve" && call.init?.method === "POST")).toBe(true);
  expect(calls.some((call) => call.url === "/auth/csrf")).toBe(true);
});
