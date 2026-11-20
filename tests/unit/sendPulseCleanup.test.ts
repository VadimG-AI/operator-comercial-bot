import { describe, expect, test } from "vitest";

import {
  evaluateCleanupCandidate,
  usageAction,
  type CleanupCandidate,
} from "../../src/control/sendPulseCleanup.js";

const now = new Date("2026-10-20T12:00:00.000Z");
const base: CleanupCandidate = {
  contactId: "contact-1",
  providerContactId: "provider-1",
  lastActivityAt: new Date("2026-09-01T12:00:00.000Z"),
  hasActiveConversation: false,
  hasOpenOrder: false,
  hasComplaint: false,
  hasOpenException: false,
  hasPendingJob: false,
  hasLocalPersistenceProof: true,
};

describe("SendPulse cleanup policy", () => {
  test("alerts at 80 percent and considers cleanup at 90 percent", () => {
    expect(usageAction({ used: 79, limit: 100 })).toBe("none");
    expect(usageAction({ used: 80, limit: 100 })).toBe("alert");
    expect(usageAction({ used: 90, limit: 100 })).toBe("cleanup");
  });

  test("only locally persisted contacts inactive for more than 35 days are eligible", () => {
    expect(evaluateCleanupCandidate(base, now)).toEqual({ eligible: true, reasons: [] });
    expect(
      evaluateCleanupCandidate(
        { ...base, lastActivityAt: new Date("2026-09-15T12:00:00.000Z") },
        now,
      ).eligible,
    ).toBe(false);
    expect(evaluateCleanupCandidate({ ...base, hasLocalPersistenceProof: false }, now).eligible).toBe(false);
  });

  test.each([
    "hasActiveConversation",
    "hasOpenOrder",
    "hasComplaint",
    "hasOpenException",
    "hasPendingJob",
  ] as const)("protects contact when %s is true", (field) => {
    expect(evaluateCleanupCandidate({ ...base, [field]: true }, now).eligible).toBe(false);
  });
});
