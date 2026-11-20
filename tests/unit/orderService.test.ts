import { describe, expect, test, vi } from "vitest";
import type { Pool, PoolClient } from "pg";

import { createOrderService } from "../../src/orders/orderService.js";
import type { GoogleSheetsClient } from "../../src/orders/googleSheetsClient.js";
import type { Catalog } from "../../src/orders/types.js";

describe("order registration recovery", () => {
  test("reconciles an expired writing order before validating against the current catalog", async () => {
    vi.useFakeTimers();
    const startedAt = new Date("2026-11-06T12:00:00.000Z");
    vi.setSystemTime(startedAt);
    try {
      const orderId = "order-1";
      const externalKey = "meta:message-1";
      let storedStatus = "writing";
      let updatedAt = new Date(startedAt.getTime() - 10 * 60_000);
      const rowNumbers = [654];
      const orderRow = () => ({
        id: orderId,
        source: "F",
        source_order_id: externalKey,
        status: "approved",
        customer_name: "Ana Popescu",
        customer_phone: "060000000",
        delivery_address: "Chișinău, str. Decebal 10",
        page: "Skin Look",
        created_at: new Date("2026-11-06T11:50:00.000Z"),
        updated_at: updatedAt,
        sheet_status: storedStatus,
      });
      const lines = [{
        sku: "SKU-1",
        product_name: "Produs 1",
        quantity: 1,
        unit_price: "249.00",
        offer_total: null,
      }];
      const claimClient = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("SELECT * FROM orders")) return { rows: [orderRow()], rowCount: 1 };
          if (sql.includes("SELECT sku, product_name")) return { rows: lines, rowCount: 1 };
          if (sql.includes("SET sheet_status = 'writing'")) {
            storedStatus = "writing";
            updatedAt = new Date(Date.now());
          }
          if (sql.includes("SET sheet_status = 'written'")) {
            storedStatus = "written";
            updatedAt = new Date(Date.now());
          }
          return { rows: [], rowCount: 1 };
        }),
        release: vi.fn(),
      } as unknown as PoolClient;
      const receiptClient = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("SET sheet_status = 'retry'")) storedStatus = "retry";
          if (sql.includes("SET sheet_status = 'written'")) storedStatus = "written";
          if (sql.includes("SET sheet_status = 'written'")) updatedAt = new Date(Date.now());
          return { rows: [], rowCount: 1 };
        }),
        release: vi.fn(),
      } as unknown as PoolClient;
      const pool = {
        connect: vi.fn(async () => claimClient),
        query: vi.fn(async (sql: string) => {
          if (sql.includes("SET sheet_status = 'retry'")) storedStatus = "retry";
          return { rows: [], rowCount: 1 };
        }),
      } as unknown as Pool;
      const sheets = {
        findByExternalKey: vi.fn()
          .mockRejectedValueOnce(new Error("temporary lookup error"))
          .mockResolvedValueOnce({ externalKey, rowNumbers }),
        appendOrder: vi.fn(),
      } as unknown as GoogleSheetsClient;
      const catalog: Catalog = new Map([
        ["SKU-1", { sku: "SKU-1", name: "Produs 1", offers: new Map([[1, 250]]) }],
      ]);
      const service = createOrderService({ pool, catalog, sheets });

      await expect(service.registerOrder(orderId)).resolves.toBe("retry");
      expect(storedStatus).toBe("writing");

      vi.advanceTimersByTime(5 * 60_000);
      await expect(service.registerOrder(orderId)).resolves.toBe("already_written");

      expect(sheets.findByExternalKey).toHaveBeenCalledTimes(2);
      expect(sheets.appendOrder).not.toHaveBeenCalled();
      expect(storedStatus).toBe("written");
    } finally {
      vi.useRealTimers();
    }
  });
});
