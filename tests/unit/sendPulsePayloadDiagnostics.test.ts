import { describe, expect, test } from "vitest";

import { describeSendPulsePayload } from "../../src/channels/sendpulse/schemas.js";

describe("SendPulse payload diagnostics", () => {
  test("reports_only_safe_shape_flags_for_a_supported_event", () => {
    const payload = [
      {
        title: "outgoing_message",
        service: "instagram",
        access_token: "token-secret",
        info: {
          message: {
            channel_data: {
              message_id: "message-id-secret",
              message: {
                mid: "message-mid-secret",
                text: null,
                attachments: [{ url: "https://private.example/attachment" }],
              },
            },
          },
        },
        contact: { last_message: "private contact message" },
      },
    ];

    const diagnostic = describeSendPulsePayload(payload);

    expect(diagnostic).toEqual({
      batchSize: 1,
      eventKind: "outgoing_message",
      service: "instagram",
      hasInfo: true,
      hasChannelMessage: true,
      hasMessageId: true,
      hasMid: true,
      textShape: "null",
      hasAttachments: true,
      hasLastMessage: true,
    });
    const serialized = JSON.stringify(diagnostic);
    for (const privateValue of [
      "token-secret",
      "message-id-secret",
      "message-mid-secret",
      "https://private.example/attachment",
      "private contact message",
    ]) {
      expect(serialized).not.toContain(privateValue);
    }
  });

  test("limits_batch_size_and_marks_unknown_shapes_as_unsupported", () => {
    const payload = Array.from({ length: 105 }, () => ({
      title: "unknown_event",
      service: "whatsapp",
      info: null,
      contact: {},
    }));

    expect(describeSendPulsePayload(payload)).toEqual({
      batchSize: 100,
      eventKind: "unsupported",
      service: "unsupported",
      hasInfo: false,
      hasChannelMessage: false,
      hasMessageId: false,
      hasMid: false,
      textShape: "missing",
      hasAttachments: false,
      hasLastMessage: false,
    });
  });

  test("distinguishes_body_object_text_and_missing_nontext_values", () => {
    const bodyObject = [
      {
        info: {
          message: {
            channel_data: { message: { text: { body: "private text" } } },
          },
        },
      },
    ];
    const otherShape = [
      {
        info: {
          message: {
            channel_data: { message: { text: { caption: "private caption" } } },
          },
        },
      },
    ];
    const missingText = [{ info: { message: { channel_data: { message: {} } } } }];

    expect(describeSendPulsePayload(bodyObject).textShape).toBe("body_object");
    expect(describeSendPulsePayload(otherShape).textShape).toBe("other");
    expect(describeSendPulsePayload(missingText).textShape).toBe("missing");
  });
});
