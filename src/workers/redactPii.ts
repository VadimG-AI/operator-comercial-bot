const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu;
const phonePattern = /(?:\+|00)?\d(?:[\s()./-]*\d){6,14}/gu;

export function redactPii(value: string): string {
  return value
    .replace(emailPattern, "[redacted-email]")
    .replace(phonePattern, (match) => {
      const digitCount = match.replace(/\D/gu, "").length;
      return digitCount >= 7 && digitCount <= 15
        ? "[redacted-phone]"
        : match;
    });
}

export function redactUnknown(value: unknown): unknown {
  if (typeof value === "string") return redactPii(value);
  if (Array.isArray(value)) return value.map(redactUnknown);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, redactUnknown(entry)]),
    );
  }
  return value;
}
