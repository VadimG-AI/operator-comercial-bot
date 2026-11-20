import { describe, expect, it } from "vitest";

import {
  claimHumanOwnership,
  resolveInboundOwnership,
  resolveOutboundOwnership,
  type SalesOwnership,
} from "../../src/conversation/ownership.js";

describe("conversation ownership", () => {
  const now = new Date("2026-11-08T10:00:00.000Z");

  it("does not transfer AI ownership for an outbound message sent by us", () => {
    const current: SalesOwnership = {
      owner: "ai",
      ownerSource: "system",
      ownerUntil: null,
    };

    expect(resolveOutboundOwnership(current, true, now)).toEqual(current);
  });

  it("gives an unknown (operator) outbound message a 60-minute pause (owner decision 12.11.2026)", () => {
    const current: SalesOwnership = {
      owner: "ai",
      ownerSource: "system",
      ownerUntil: null,
    };

    expect(resolveOutboundOwnership(current, false, now)).toEqual({
      owner: "human",
      ownerSource: "meta",
      ownerUntil: new Date(now.getTime() + 60 * 60 * 1_000),
    });
  });

  it("keeps an explicit dashboard takeover without an expiry", () => {
    expect(claimHumanOwnership("dashboard", null)).toEqual({
      owner: "human",
      ownerSource: "dashboard",
      ownerUntil: null,
    });
  });

  it("keeps the operator during the 60-minute pause even if the customer writes", () => {
    const activePause: SalesOwnership = {
      owner: "human",
      ownerSource: "meta",
      ownerUntil: new Date(now.getTime() + 30 * 60 * 1_000),
    };

    expect(resolveInboundOwnership(activePause, now)).toEqual(activePause);
  });

  it("returns ownership to AI on the first inbound after the pause has ended", () => {
    const expiredPause: SalesOwnership = {
      owner: "human",
      ownerSource: "meta",
      ownerUntil: new Date(now.getTime() - 1),
    };

    expect(resolveInboundOwnership(expiredPause, now)).toEqual({
      owner: "ai",
      ownerSource: "system",
      ownerUntil: null,
    });
  });

  it("a dashboard takeover never expires on inbound", () => {
    const dashboard: SalesOwnership = { owner: "human", ownerSource: "dashboard", ownerUntil: null };
    expect(resolveInboundOwnership(dashboard, now)).toEqual(dashboard);
  });
});
