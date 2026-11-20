import { describe, expect, test, vi } from "vitest";

import { createCleanupWorker, type CleanupReport } from "../../src/workers/cleanupWorker.js";
import type { CleanupCandidate } from "../../src/control/sendPulseCleanup.js";

const now = new Date("2026-10-20T12:00:00.000Z");
const eligible: CleanupCandidate = {
  contactId: "eligible",
  providerContactId: "sp-eligible",
  lastActivityAt: new Date("2026-08-01T00:00:00.000Z"),
  hasActiveConversation: false,
  hasOpenOrder: false,
  hasComplaint: false,
  hasOpenException: false,
  hasPendingJob: false,
  hasLocalPersistenceProof: true,
};

describe("cleanup worker", () => {
  test("execute deletes only eligible candidate and always allows resubscribe", async () => {
    const deleted: Array<{ id: string; allowResubscribe: true }> = [];
    const recent: CleanupReport = {
      id: "dry-1",
      mode: "dry-run",
      createdAt: new Date("2026-10-20T10:00:00.000Z"),
      usage: { used: 95, limit: 100 },
      eligibleProviderIds: ["sp-eligible"],
      deletedProviderIds: [],
    };
    const worker = createCleanupWorker({
      now: () => now,
      client: {
        getUsage: vi.fn(async () => ({ used: 95, limit: 100 })),
        deleteContact: vi.fn(async (id, allowResubscribe) => {
          deleted.push({ id, allowResubscribe });
        }),
      },
      store: {
        selectCandidates: vi.fn(async () => [
          eligible,
          { ...eligible, contactId: "active", providerContactId: "sp-active", hasOpenOrder: true },
        ]),
        cleanupEnabled: vi.fn(async () => true),
        productionDeletionApproved: vi.fn(async () => true),
        latestDryRun: vi.fn(async () => recent),
        saveReport: vi.fn(async (report) => ({ ...report, id: "execute-1" })),
      },
    });

    const report = await worker.runSendPulseCleanup("execute");
    expect(deleted).toEqual([{ id: "sp-eligible", allowResubscribe: true }]);
    expect(report.deletedProviderIds).toEqual(["sp-eligible"]);
  });

  test("execute is blocked without enabled switch, production approval and fresh dry-run", async () => {
    const worker = createCleanupWorker({
      now: () => now,
      client: { getUsage: vi.fn(), deleteContact: vi.fn() },
      store: {
        selectCandidates: vi.fn(),
        cleanupEnabled: vi.fn(async () => false),
        productionDeletionApproved: vi.fn(async () => false),
        latestDryRun: vi.fn(async () => null),
        saveReport: vi.fn(),
      },
    });
    await expect(worker.runSendPulseCleanup("execute")).rejects.toThrow(/not authorized/i);
  });
});
