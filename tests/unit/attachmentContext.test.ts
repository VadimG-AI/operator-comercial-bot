import { describe, expect, test } from "vitest";

import {
  classifyMetaAttachmentPayload,
  classifyMetaAttachments,
} from "../../src/channels/meta/attachmentContext.js";

describe("Meta attachment context", () => {
  test("extracts_and_classifies_attachments_from_the_normalized_meta_raw_payload", () => {
    expect(classifyMetaAttachmentPayload({
      hasAttachments: true,
      raw: {
        message: {
          attachments: [{ type: "image", payload: { url: "https://cdn.example/photo.jpg" } }],
        },
      },
    })).toEqual({ kind: "image", imageUrl: "https://cdn.example/photo.jpg" });
  });

  test("fails_closed_when_hasAttachments_is_true_but_no_supported_payload_is_available", () => {
    expect(classifyMetaAttachmentPayload({ hasAttachments: true, raw: {} })).toEqual({
      kind: "unsupported",
      reason: "unknown",
    });
  });

  test("classifies_a_sticker_as_a_reaction", () => {
    expect(classifyMetaAttachments([
      {
        type: "sticker",
        payload: {
          url: "https://scontent.example/sticker.png",
          sticker_id: 369239263222822,
        },
      },
    ])).toEqual({ kind: "reaction" });
  });

  test("classifies_a_like_as_a_reaction", () => {
    expect(classifyMetaAttachments([{ type: "like", payload: {} }])).toEqual({
      kind: "reaction",
    });
  });

  test("classifies_the_meta_image_and_sticker_duplicate_as_one_reaction", () => {
    expect(classifyMetaAttachments([
      {
        type: "image",
        payload: {
          url: "https://scontent.example/sticker.png",
          sticker_id: 369239263222822,
        },
      },
      {
        type: "sticker",
        payload: {
          url: "https://scontent.example/sticker.png",
          sticker_id: 369239263222822,
        },
      },
    ])).toEqual({ kind: "reaction" });
  });

  test("keeps_a_real_photo_when_a_separate_sticker_is_attached", () => {
    expect(classifyMetaAttachments([
      {
        type: "image",
        payload: { url: "https://cdn.example/customer-photo.jpg" },
      },
      {
        type: "sticker",
        payload: {
          url: "https://scontent.example/sticker.png",
          sticker_id: 369239263222822,
        },
      },
    ])).toEqual({
      kind: "image",
      imageUrl: "https://cdn.example/customer-photo.jpg",
    });
  });

  test("classifies_a_same_url_image_and_sticker_duplicate_as_a_reaction", () => {
    expect(classifyMetaAttachments([
      {
        type: "image",
        payload: { url: "https://scontent.example/sticker.png" },
      },
      {
        type: "sticker",
        payload: {
          url: "https://scontent.example/sticker.png",
          sticker_id: 369239263222822,
        },
      },
    ])).toEqual({ kind: "reaction" });
  });

  test("keeps_one_https_url_for_a_real_image", () => {
    expect(classifyMetaAttachments([
      {
        type: "image",
        payload: { url: "https://cdn.example/customer-photo.jpg" },
      },
    ])).toEqual({
      kind: "image",
      imageUrl: "https://cdn.example/customer-photo.jpg",
    });
  });

  test("returns_none_when_meta_has_no_attachments", () => {
    expect(classifyMetaAttachments(undefined)).toEqual({ kind: "none" });
    expect(classifyMetaAttachments([])).toEqual({ kind: "none" });
  });

  test.each([
    ["audio", "audio"],
    ["video", "video"],
    ["file", "file"],
  ] as const)("marks_%s_as_unsupported_with_a_safe_reason", (type, reason) => {
    const result = classifyMetaAttachments([
      { type, payload: { url: "https://cdn.example/private-media", name: "client@example.com" } },
    ]);

    expect(result).toEqual({ kind: "unsupported", reason });
    expect(JSON.stringify(result)).not.toContain("client@example.com");
    expect(JSON.stringify(result)).not.toContain("private-media");
  });

  test("returns_only_the_first_eligible_image", () => {
    expect(classifyMetaAttachments([
      { type: "image", payload: { url: "https://cdn.example/first.jpg" } },
      { type: "image", payload: { url: "https://cdn.example/second.jpg" } },
    ])).toEqual({
      kind: "image",
      imageUrl: "https://cdn.example/first.jpg",
    });
  });

  test("rejects_a_non_https_image_url_without_retaining_the_url", () => {
    const result = classifyMetaAttachments([
      { type: "image", payload: { url: "http://cdn.example/private?email=client@example.com" } },
    ]);

    expect(result).toEqual({ kind: "unsupported", reason: "invalid_url" });
    expect(JSON.stringify(result)).not.toContain("client@example.com");
    expect(JSON.stringify(result)).not.toContain("cdn.example");
  });
});
