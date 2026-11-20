import { z } from "zod";

import type { OrderDraft } from "../../orders/types.js";

const addressSchema = z.object({
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  phone: z.string().nullish(),
  address1: z.string().nullish(),
  address2: z.string().nullish(),
  city: z.string().nullish(),
});

const schema = z.object({
  id: z.union([z.string(), z.number()]),
  created_at: z.string(),
  note_attributes: z
    .array(z.object({ name: z.string(), value: z.string().nullish() }))
    .default([]),
  shipping_address: addressSchema,
  line_items: z.array(
    z.object({
      sku: z.string().nullish(),
      name: z.string(),
      quantity: z.number().int().positive(),
      price: z.union([z.string(), z.number()]),
    }),
  ),
  // Email fields are intentionally absent from the output contract.
  email: z.unknown().optional(),
  contact_email: z.unknown().optional(),
});

function joined(
  parts: Array<string | null | undefined>,
  separator = ", ",
): string | undefined {
  const value = parts
    .map((part) => part?.trim())
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join(separator);
  return value.length === 0 ? undefined : value;
}

export function mapShopifyOrder(payload: unknown): OrderDraft {
  const parsed = schema.parse(payload);
  const route = parsed.note_attributes.find(
    (attribute) => attribute.name.toLowerCase() === "crm_route",
  )?.value;
  const page = route === "S" ? "Skin Look" : route === "D" ? "Online" : undefined;
  const draft: OrderDraft = {
    externalKey: `shopify:${String(parsed.id)}`,
    source: "shopify",
    createdAt: new Date(parsed.created_at),
    items: parsed.line_items.map((item) => ({
      ...(item.sku === null || item.sku === undefined ? {} : { sku: item.sku }),
      productName: item.name,
      quantity: item.quantity,
      unitPrice: Number(item.price),
    })),
  };
  const customerName = joined([
    parsed.shipping_address.first_name,
    parsed.shipping_address.last_name,
  ], " ");
  const address = joined([
    parsed.shipping_address.address1,
    parsed.shipping_address.address2,
    parsed.shipping_address.city,
  ]);
  if (customerName !== undefined) draft.customerName = customerName;
  if (parsed.shipping_address.phone !== null && parsed.shipping_address.phone !== undefined) {
    draft.phone = parsed.shipping_address.phone;
  }
  if (address !== undefined) draft.address = address;
  if (page !== undefined) draft.page = page;
  return draft;
}
