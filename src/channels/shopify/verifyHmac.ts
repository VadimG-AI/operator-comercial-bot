import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyShopifyHmac(
  rawBody: Buffer,
  header: string,
  secret: string,
): boolean {
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  let received: Buffer;
  try {
    received = Buffer.from(header, "base64");
  } catch {
    return false;
  }
  return received.length === expected.length && timingSafeEqual(received, expected);
}
