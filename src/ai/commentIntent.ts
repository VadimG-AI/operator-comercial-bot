export function isCommentNoise(text: string): boolean {
  const withoutMentions = text.replace(/(?:^|\s)@[\p{L}\p{N}_.-]+/gu, " ");
  return withoutMentions.replace(/[^\p{L}\p{N}]+/gu, "").length === 0;
}
