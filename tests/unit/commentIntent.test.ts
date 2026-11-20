import { describe, expect, test } from "vitest";

import { isCommentNoise } from "../../src/ai/commentIntent.js";

describe("Meta comment noise filter", () => {
  test.each(["😍🔥", "@maria", "@maria @ana", "...", "👍 @maria"])(
    "ignores a comment without a commercial message: %s",
    (text) => expect(isCommentNoise(text)).toBe(true),
  );

  test.each(["Cât costă?", "Vreau și eu", "Livrați prin poștă?", "Este bun pentru ten uscat?"])(
    "keeps a substantive customer comment: %s",
    (text) => expect(isCommentNoise(text)).toBe(false),
  );
});
