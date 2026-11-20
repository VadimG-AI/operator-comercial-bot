import { describe, expect, test } from "vitest";

import * as shadowReviewJob from "../../src/workers/shadowReviewJob.js";

describe("Meta conversation entry messages", () => {
  test("extracts the ad title even when the ad ID has no manual route", () => {
    const adSearchHintFor = (
      shadowReviewJob as unknown as Record<string, unknown>
    ).adSearchHintFor;

    expect(adSearchHintFor).toBeTypeOf("function");
    if (typeof adSearchHintFor !== "function") return;
    expect(adSearchHintFor({
      referral: {
        ad_id: "new-ad",
        ads_context_data: { ad_title: "cusion vipbac 05.11 foto 2" },
      },
    })).toBe("cusion vipbac 05.11 foto 2");
  });

  test("recognizes only entry actions, not a real short customer question", () => {
    const isConversationEntryMessage = (
      shadowReviewJob as unknown as Record<string, unknown>
    ).isConversationEntryMessage;

    expect(isConversationEntryMessage).toBeTypeOf("function");
    if (typeof isConversationEntryMessage !== "function") return;

    expect(isConversationEntryMessage("Începe")).toBe(true);
    expect(isConversationEntryMessage("  START  ")).toBe(true);
    expect(isConversationEntryMessage("Начать")).toBe(true);
    expect(isConversationEntryMessage("Pret?")).toBe(false);
    expect(isConversationEntryMessage("La ce preț este pila electrică?")).toBe(false);
  });

  test("recognizes a normalized Meta comment and its post id", () => {
    const module = shadowReviewJob as unknown as Record<string, unknown>;
    const isMetaCommentEntry = module.isMetaCommentEntry;
    const commentPostIdFor = module.commentPostIdFor;
    const payload = {
      channel: "facebook_comment",
      referral: { source: "COMMENT", post_id: "post-9" },
      commentContext: { commentId: "comment-7", postId: "post-9" },
    };

    expect(isMetaCommentEntry).toBeTypeOf("function");
    expect(commentPostIdFor).toBeTypeOf("function");
    if (typeof isMetaCommentEntry !== "function" || typeof commentPostIdFor !== "function") return;
    expect(isMetaCommentEntry(payload)).toBe(true);
    expect(commentPostIdFor(payload)).toBe("post-9");
  });

  test("accepts a readable post title and fails closed only without usable post context", () => {
    const helper = (
      shadowReviewJob as unknown as Record<string, unknown>
    ).commentContextFailureReason;

    expect(helper).toBeTypeOf("function");
    if (typeof helper !== "function") return;

    expect(helper(false, undefined, undefined)).toBeUndefined();
    expect(helper(true, undefined, undefined)).toBe("comment_context_unavailable");
    expect(helper(true, { title: "VIPABC" }, undefined)).toBeUndefined();
    expect(helper(true, { title: "", landingUrl: "https://example.test/" }, undefined))
      .toBe("comment_landing_unavailable");
    expect(helper(
      true,
      { title: "VIPABC", landingUrl: "https://example.test/" },
      { url: "https://example.test/", title: "VIPABC", text: "ofertă" },
    )).toBeUndefined();
  });
});
