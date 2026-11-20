import { describe, expect, test, vi } from "vitest";

import {
  createInstagramWorkerWiring,
  shouldCreateOutboundService,
  type InstagramWorkerConfig,
} from "../../src/channels/instagram/workerWiring.js";

const instagramConfig: InstagramWorkerConfig = {
  pageId: "page-1",
  businessId: "business-1",
  pageAccessTokenFile: "synthetic-token-path",
  graphVersion: "v26.0",
};

function factories() {
  return {
    readPageToken: vi.fn(() => "synthetic-page-token"),
    createClient: vi.fn((config: {
      pageId: string;
      pageAccessToken: string;
      graphVersion: string;
    }) => ({ config })),
    createConversationReader: vi.fn((config: {
      pageId: string;
      businessId: string;
      pageAccessToken: string;
      graphVersion: string;
    }) => ({ config })),
  };
}

describe("Instagram worker wiring", () => {
  test("does not read a token or create Instagram clients/readers when config is absent", () => {
    const deps = factories();

    const wiring = createInstagramWorkerWiring(undefined, deps);

    expect(wiring).toBeUndefined();
    expect(deps.readPageToken).not.toHaveBeenCalled();
    expect(deps.createClient).not.toHaveBeenCalled();
    expect(deps.createConversationReader).not.toHaveBeenCalled();
  });

  test("reads the configured token once and builds the Instagram client and reader", () => {
    const deps = factories();

    const wiring = createInstagramWorkerWiring(instagramConfig, deps);

    expect(deps.readPageToken).toHaveBeenCalledOnce();
    expect(deps.readPageToken).toHaveBeenCalledWith("synthetic-token-path");
    expect(deps.createClient).toHaveBeenCalledOnce();
    expect(deps.createClient).toHaveBeenCalledWith({
      pageId: "page-1",
      pageAccessToken: "synthetic-page-token",
      graphVersion: "v26.0",
    });
    expect(deps.createConversationReader).toHaveBeenCalledOnce();
    expect(deps.createConversationReader).toHaveBeenCalledWith({
      pageId: "page-1",
      businessId: "business-1",
      pageAccessToken: "synthetic-page-token",
      graphVersion: "v26.0",
    });
    expect(wiring).toEqual({
      graphConfig: {
        pageId: "page-1",
        businessId: "business-1",
        pageAccessToken: "synthetic-page-token",
        graphVersion: "v26.0",
      },
      client: { config: { pageId: "page-1", pageAccessToken: "synthetic-page-token", graphVersion: "v26.0" } },
      conversationReader: {
        config: {
          pageId: "page-1",
          businessId: "business-1",
          pageAccessToken: "synthetic-page-token",
          graphVersion: "v26.0",
        },
      },
    });
  });

  test.each([
    { aiResponds: false, sendMode: "live" as const },
    { aiResponds: true, sendMode: "off" as const },
    { aiResponds: true, sendMode: "shadow" as const },
  ])("Instagram alone does not activate outbound for $sendMode with AI=$aiResponds", ({ aiResponds, sendMode }) => {
    const deps = factories();
    const wiring = createInstagramWorkerWiring(instagramConfig, deps);

    expect(wiring).toBeDefined();
    expect(shouldCreateOutboundService({
      sendPulseConfigured: false,
      metaConfigured: false,
      instagramConfigured: wiring !== undefined,
      aiResponds,
      sendMode,
    })).toBe(false);
  });

  test.each([
    { sendPulseConfigured: true, metaConfigured: false },
    { sendPulseConfigured: false, metaConfigured: true },
  ])("preserves existing SendPulse/Meta outbound setup", ({ sendPulseConfigured, metaConfigured }) => {
    expect(shouldCreateOutboundService({
      sendPulseConfigured,
      metaConfigured,
      instagramConfigured: false,
      aiResponds: false,
      sendMode: "off",
    })).toBe(true);
  });

  test.each(["approval", "live"] as const)("allows configured Instagram outbound in %s mode when AI responds", (sendMode) => {
    expect(shouldCreateOutboundService({
      sendPulseConfigured: false,
      metaConfigured: false,
      instagramConfigured: true,
      aiResponds: true,
      sendMode,
    })).toBe(true);
  });
});
