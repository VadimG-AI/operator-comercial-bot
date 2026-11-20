import { describe, expect, test } from "vitest";

import { createAlertService, createMemoryAlertStore, type RedactedAlert } from "../../src/control/alerts.js";

describe("operational alerts", () => {
  test("redacts PII, deduplicates for 15 minutes and emits one recovery", async () => {
    let clock = new Date("2026-10-20T12:00:00.000Z");
    const sent: RedactedAlert[] = [];
    const service = createAlertService({
      now: () => clock,
      store: createMemoryAlertStore(),
      sinks: [{ send: async (alert) => void sent.push(alert) }],
    });
    const sensitive = {
      code: "SENDPULSE_DOWN",
      severity: "critical" as const,
      entityType: "provider",
      entityId: "sendpulse",
      details: {
        phone: "+37369123456",
        address: "str. Test 10",
        messageBody: "Vreau produsul",
      },
    };

    await expect(service.raiseAlert(sensitive)).resolves.toBe("created");
    clock = new Date("2026-10-20T12:10:00.000Z");
    await expect(service.raiseAlert(sensitive)).resolves.toBe("deduplicated");
    await expect(service.resolveAlert("SENDPULSE_DOWN", "provider", "sendpulse")).resolves.toBe("created");
    await expect(service.resolveAlert("SENDPULSE_DOWN", "provider", "sendpulse")).resolves.toBe("deduplicated");

    expect(sent).toHaveLength(2);
    expect(sent.map((alert) => alert.status)).toEqual(["active", "resolved"]);
    const serialized = JSON.stringify(sent);
    expect(serialized).not.toContain("+37369123456");
    expect(serialized).not.toContain("str. Test 10");
    expect(serialized).not.toContain("Vreau produsul");
  });
});
