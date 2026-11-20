import type { PoolClient } from "pg";

import type { RuntimeKnowledge } from "../ai/runtimeKnowledge.js";
import type { ConversationMessage } from "../ai/conversationState.js";
import type { SalesState } from "../conversation/salesState.js";
import {
  snapshotLinesForAcceptedOffer,
  type ConversationOfferSnapshot,
} from "../conversation/offerSnapshot.js";
import { missingOrderFields } from "../conversation/orderStateReducer.js";
import { validateOrderDraft } from "./validateOrder.js";
import { resolveDeliveryPolicy } from "./deliveryPolicy.js";
import type { Catalog, CatalogItem, OrderDraft, OrderItemDraft, ValidOrder } from "./types.js";

export type AiOrderDraftInput = {
  inboundMessageId: string;
  conversationId: string;
  messages: readonly ConversationMessage[];
  productSku: string | null;
  quantity: number | null;
  offerAccepted: boolean;
  createdAt: Date;
  profileName?: string;
  // Reclama din care a venit clientul și totalul ofertei acceptate, așa cum l-a înțeles modelul.
  adId?: string;
  acceptedOfferTotal?: number | null;
  salesState?: SalesState;
  offerSnapshot?: ConversationOfferSnapshot;
};

export type CustomerOrderFields = {
  customerName?: string;
  phone?: string;
  address?: string;
};

export type PendingAiOrderDraft = {
  inboundMessageId: string;
  conversationId: string;
  sourceOrderId: string;
  order: ValidOrder;
};

export type AiOrderDraftResult =
  | { valid: true; draft: PendingAiOrderDraft }
  | { valid: false; reasons: string[] };

function explicitPurchaseDisposition(
  messages: readonly { role: string; text: string }[],
): "accepted" | "rejected" | null {
  const intent = /(?:^|[^\p{L}\p{N}])(?:vreau\s+sa\s+(?:comand|cumpar|probez|incerc)|as\s+vrea\s+sa\s+(?:comand|cumpar|probez|incerc)|dore(?:sc|c)\s+(?:(?:sa\s+)?(?:comand|cumpar|probez|incerc)|(?:(?:pentru\s+inceput\s+)?(?:\d+|o|un(?:a)?|doua|trei)\s+(?:buc(?:ata|ati)?|crem(?:a|e)|produs(?:ul|e)?)))|pentru\s+inceput\s*[-:]?\s*(?:\d+|o|un(?:a)?|doua|trei)\s*buc(?:ata|ati)?|accept(?:\s+(?:oferta|comanda))?|confirm(?:\s+comanda)?|comand|cumpar|хочу\s+(?:заказать|купить)|закажу|заказать|оформите\s+заказ|подтверждаю(?:\s+заказ)?|беру)(?=$|[^\p{L}\p{N}])/iu;
  const negatedIntent = /(?:^|[^\p{L}\p{N}])(?:(?:nu|nici|не|нет)(?=$|[^\p{L}\p{N}]).*(?:accept|confirm|comand|cumpar|заказ|куп|беру|подтверждаю)|(?:anulez|anulati|anuleaza|renunt|m-am\s+razgandit|отмен(?:ить|ите|яю)|передумал(?:а)?).*(?:comand|заказ)?)(?=$|[^\p{L}\p{N}])/iu;
  let disposition: "accepted" | "rejected" | null = null;
  for (const message of messages) {
    if (message.role !== "customer" && message.role !== "client") continue;
    const text = message.text
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/gu, "")
      .toLocaleLowerCase("ro-MD")
      .trim();
    if (text.length === 0 || /[?؟]/u.test(text)) continue;
    if (negatedIntent.test(text)) {
      disposition = "rejected";
    } else if (intent.test(text)) {
      disposition = "accepted";
    }
  }
  return disposition;
}

export function hasExplicitPurchaseIntent(
  messages: readonly { role: string; text: string }[],
): boolean {
  return explicitPurchaseDisposition(messages) === "accepted";
}

export function hasExplicitPurchaseRejection(
  messages: readonly { role: string; text: string }[],
): boolean {
  return explicitPurchaseDisposition(messages) === "rejected";
}

export function extractCustomerOrderFields(
  messages: readonly ConversationMessage[],
): CustomerOrderFields {
  const customerMessages = messages
    .filter((message) => message.role === "customer")
    .map((message) => message.text.trim())
    .filter((message) => message.length > 0);
  const phonePattern = /(?:\+|00)?\d(?:[\s()./-]*\d){6,14}/u;
  const namePrefixPattern =
    /(?:mă\s+numesc|ma\s+numesc|numele\s+meu\s+este|eu\s+sunt|sunt|меня\s+зовут)\s+((?!(?:din|la|în|in|de|из|в|на)\s)[\p{L}][\p{L}'’-]+(?:\s+[\p{L}][\p{L}'’-]+){1,2})/iu;
  const addressLabelPattern =
    /(?:^|[,;\n])\s*(?:adresa(?:\s+de\s+livrare)?|livrare|locuiesc|адрес(?:\s+доставки)?)\s*[:\-]?\s*([^;\n?؟]+)/iu;
  const addressMarkerPattern =
    /(?:^|[\s,])(?:str(?:ada)?\.?|sat(?:ul)?|com(?:una)?\.?|raion(?:ul)?|r-nul|oraș(?:ul)?|oras(?:ul)?|municipiul|mun\.?|chișinău|chisinau|bălți|balti|botanica|durlești|durlesti|tiraspol|тираспол|sucleia|sukleia|суклея|ул(?:ица)?\.?|дом|рабочая)(?=\s|[.,]|$)/iu;
  const localityOnlyPattern =
    /^\s*(?:(?:(?:mun(?:icipiul)?\.?|sat(?:ul)?|com(?:una)?\.?|oraș(?:ul)?|oras(?:ul)?|raion(?:ul)?|r-nul)\s+[\p{L}'’-]+(?:\s+[\p{L}'’-]+){0,3})|chișinău|chisinau|bălți|balti|botanica|durlești|durlesti)[.,]?\s*$/iu;

  let customerName: string | undefined;
  for (const message of customerMessages) {
    const named = message.match(namePrefixPattern)?.[1]?.trim();
    if (named !== undefined && hasNameAndSurname(named)) {
      customerName = named.replace(/[.,;!?]+$/u, "").trim();
      break;
    }
  }

  // Prefer explicit declarations across the full conversation to a bare name
  // that may appear in an unrelated customer message.
  for (const message of customerMessages) {
    if (customerName !== undefined) break;
    const bare = message.replace(/[.,;!?]+$/u, "").trim();
    if (/^\p{Lu}[\p{L}'’-]+(?:\s+\p{Lu}[\p{L}'’-]+){1,2}$/u.test(bare)) {
      customerName = bare;
      break;
    }
  }

  // În rusă numele este adesea adăugat natural la sfârșitul unei propoziții,
  // fără eticheta „меня зовут”. Păstrăm numai ultimele două cuvinte cu majusculă.
  for (const message of customerMessages) {
    if (customerName !== undefined) break;
    const trailing = message.match(
      /(?:^|\s)([\p{Lu}][\p{L}'’-]+\s+[\p{Lu}][\p{L}'’-]+)[.,;!?]?\s*$/u,
    )?.[1]?.trim();
    if (trailing !== undefined && hasNameAndSurname(trailing)) {
      customerName = trailing;
    }
  }

  const phone = customerMessages
    .map((message) => message.match(phonePattern)?.[0]?.trim())
    .find((value) => value !== undefined);

  const explicitAddresses = customerMessages
    .map((message) => message.match(addressLabelPattern)?.[1]?.trim())
    .filter((value): value is string => value !== undefined && value.length > 0)
    .map((value) => value.replace(/[.,;!?]+$/u, "").trim())
    .filter((value) => value.length > 0);
  const uniqueExplicitAddresses = [...new Set(explicitAddresses)];
  const localities = customerMessages
    .filter((message) => !/[?؟]/u.test(message) && localityOnlyPattern.test(message))
    .map((message) => message.replace(/[.,]+$/u, "").trim());
  const uniqueLocalities = [...new Set(localities)];

  const addressParts: string[] = [];
  if (uniqueExplicitAddresses.length === 1) {
    if (uniqueLocalities.length === 1) {
      const locality = uniqueLocalities[0]!;
      const explicitAddress = uniqueExplicitAddresses[0]!;
      if (!containsAddressFragment(explicitAddress, locality)) {
        addressParts.push(`${locality}, ${explicitAddress}`);
      } else {
        addressParts.push(explicitAddress);
      }
    } else if (uniqueLocalities.length === 0) {
      addressParts.push(uniqueExplicitAddresses[0]!);
    }
  } else if (uniqueExplicitAddresses.length === 0) {
    for (const message of customerMessages) {
      if (/[?؟]/u.test(message) || /^\s*(?:eu\s+)?sunt\s+(?:din|la|în|in)\s/iu.test(message)) {
        continue;
      }
      if (addressMarkerPattern.test(message)) {
        let address: string | undefined;
        address = message
          .replace(phonePattern, "")
          .replace(namePrefixPattern, "")
          .trim();
        if (customerName !== undefined) {
          address = address.replace(customerName, "").trim();
        }
        address = address.replace(/^[\s,;:.-]+|[\s,;:.-]+$/gu, "");
        if (address.length > 0 && !addressParts.includes(address)) addressParts.push(address);
      }
    }
  }

  const result: CustomerOrderFields = {};
  if (customerName !== undefined) result.customerName = customerName;
  if (phone !== undefined) result.phone = phone;
  if (addressParts.length > 0) result.address = addressParts.join(", ");
  return result;
}

export function buildAiOrderDraft(
  input: AiOrderDraftInput,
  runtimeKnowledge: RuntimeKnowledge,
): AiOrderDraftResult {
  if (
    !input.offerAccepted ||
    (input.salesState?.confirmedByCustomer !== true && !hasExplicitPurchaseIntent(input.messages))
  ) {
    return { valid: false, reasons: ["missing_explicit_acceptance"] };
  }
  if (input.inboundMessageId.trim().length === 0) {
    return { valid: false, reasons: ["missing_inbound_message_id"] };
  }
  if (input.conversationId.trim().length === 0) {
    return { valid: false, reasons: ["missing_conversation_id"] };
  }
  const productSku = input.productSku ?? input.salesState?.productSku ?? null;
  const quantity = input.quantity ?? input.salesState?.quantity ?? null;
  const sku = productSku?.trim();
  const product =
    sku === undefined || sku.length === 0
      ? undefined
      : runtimeKnowledge.products.find(
          (candidate) => candidate.sku === sku && candidate.status === "active",
        );
  if (product === undefined) return { valid: false, reasons: ["unknown_sku"] };
  if (quantity === null || !Number.isInteger(quantity) || quantity <= 0) {
    return { valid: false, reasons: ["missing_quantity"] };
  }

  const route =
    input.adId === undefined
      ? undefined
      : runtimeKnowledge.adRoutes.find((candidate) => candidate.adId === input.adId);
  const accepted =
    input.acceptedOfferTotal ?? input.salesState?.acceptedOfferTotal ?? undefined;
  let lines: Array<{ sku: string; quantity: number; offerTotal: number }>;
  const snapshotLines =
    input.offerSnapshot === undefined || accepted === undefined
      ? undefined
      : snapshotLinesForAcceptedOffer(input.offerSnapshot, product.sku, quantity, accepted);
  const bundle = route?.bundles?.find(
    (candidate) =>
      candidate.total === accepted &&
      candidate.lines.some((line) => line.sku === product.sku),
  );
  const routeOffer =
    route !== undefined && route.allowedSkus.includes(product.sku)
      ? route.offers.find((offer) => offer.quantity === quantity)
      : undefined;
  if (input.offerSnapshot !== undefined) {
    if (snapshotLines === undefined) {
      return { valid: false, reasons: ["offer_snapshot_mismatch"] };
    }
    lines = snapshotLines;
  } else if (bundle !== undefined) {
    lines = bundle.lines.map((line) => ({ sku: line.sku, quantity: line.quantity, offerTotal: line.price }));
  } else if (routeOffer !== undefined) {
    lines = [{ sku: product.sku, quantity, offerTotal: routeOffer.price }];
  } else {
    const exactOffers = runtimeKnowledge.offers.filter(
      (offer) =>
        offer.sku === product.sku &&
        offer.quantity === quantity &&
        offer.status === "active",
    );
    const uniquePrices = [...new Set(exactOffers.map((offer) => offer.price))];
    if (uniquePrices.length === 0) return { valid: false, reasons: ["unknown_offer"] };
    if (uniquePrices.length !== 1) return { valid: false, reasons: ["conflicting_offer"] };
    lines = [{ sku: product.sku, quantity, offerTotal: uniquePrices[0]! }];
  }
  const offerTotal = lines.reduce((sum, line) => sum + line.offerTotal, 0);
  if (input.offerSnapshot === undefined && route !== undefined && accepted !== undefined && accepted !== offerTotal) {
    return { valid: false, reasons: ["accepted_total_mismatch"] };
  }
  const products = new Map(
    runtimeKnowledge.products
      .filter((candidate) => candidate.status === "active")
      .map((candidate) => [candidate.sku, candidate]),
  );
  if (lines.some((line) => !products.has(line.sku))) {
    return { valid: false, reasons: ["unknown_sku"] };
  }

  const mentionedPrices = input.messages
    .filter((message) => message.role === "customer")
    .flatMap((message) => {
      const matches = message.text.matchAll(
        /(\d{1,6}(?:[.,]\d{1,2})?)\s*(?:lei|mdl|ле[йя]|руб(?:лей)?)/giu,
      );
      return [...matches].map((match) => Number(match[1]!.replace(",", ".")));
    });
  if (mentionedPrices.some((price) => Math.abs(price - offerTotal) > 0.001)) {
    return { valid: false, reasons: ["contradictory_price"] };
  }

  const profileName = input.profileName?.trim();
  const deliveryPolicy = resolveDeliveryPolicy(input.messages, {
    ...(input.salesState === undefined
      ? {}
      : {
          deliveryMethod: input.salesState.deliveryMethod,
          isTransnistria: input.salesState.isTransnistria,
        }),
    ...(profileName === undefined ? {} : { profileName }),
  });
  if (deliveryPolicy.unsupportedDeliveryMethod) {
    return { valid: false, reasons: ["unsupported_delivery_method"] };
  }
  const extractedFields = extractCustomerOrderFields(input.messages);
  const fields: CustomerOrderFields = {};
  const customerName = input.salesState?.customerName?.trim() || extractedFields.customerName;
  const phone = input.salesState?.phone?.trim() || extractedFields.phone;
  const address = input.salesState?.deliveryAddress?.trim() || extractedFields.address;
  if (customerName !== undefined) fields.customerName = customerName;
  if (phone !== undefined) fields.phone = phone;
  if (address !== undefined) fields.address = address;
  const missingFields = missingOrderFields(
    {
      quantity,
      acceptedOfferTotal: accepted ?? null,
      customerName: fields.customerName ?? null,
      phone: fields.phone ?? null,
      deliveryAddress: fields.address ?? null,
      deliveryMethod: input.salesState?.deliveryMethod ?? null,
      isTransnistria: deliveryPolicy.isTransnistria,
      confirmedByCustomer: input.salesState?.confirmedByCustomer ?? false,
    },
    deliveryPolicy,
  );
  if (missingFields.includes("customerName")) {
    return { valid: false, reasons: ["missing_customer_name"] };
  }
  const catalog: Catalog = new Map<string, CatalogItem>(
    lines.map((line) => [
      line.sku,
      { sku: line.sku, name: products.get(line.sku)!.name, offers: new Map([[line.quantity, line.offerTotal]]) },
    ]),
  );
  const items: OrderItemDraft[] = lines.map((line) => ({
    sku: line.sku,
    productName:
      input.offerSnapshot !== undefined && line.sku === product.sku
        ? input.offerSnapshot.productName
        : products.get(line.sku)!.name,
    quantity: line.quantity,
    unitPrice: Math.round((line.offerTotal / line.quantity) * 100) / 100,
    offerTotal: line.offerTotal,
  }));
  const orderDraft: OrderDraft = {
    externalKey: `meta:${input.inboundMessageId}`,
    source: "F",
    createdAt: input.createdAt,
    items,
    page: "Skin Look",
  };
  if (fields.customerName !== undefined) {
    orderDraft.customerName = fields.customerName;
  } else if (
    !deliveryPolicy.requiresCustomerProvidedFullName &&
    profileName !== undefined &&
    profileName.length > 0
  ) {
    orderDraft.customerName = profileName;
  }
  if (fields.phone !== undefined) orderDraft.phone = fields.phone;
  if (fields.address !== undefined) orderDraft.address = fields.address;

  const validated = validateOrderDraft(orderDraft, catalog);
  if (Array.isArray(validated)) {
    return { valid: false, reasons: validated.map((issue) => issue.code) };
  }

  return {
    valid: true,
    draft: {
      inboundMessageId: input.inboundMessageId,
      conversationId: input.conversationId,
      sourceOrderId: `meta:${input.inboundMessageId}`,
      order: validated,
    },
  };
}

function containsAddressFragment(address: string, fragment: string): boolean {
  const normalize = (value: string) => value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLocaleLowerCase("ro-MD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const normalizedAddress = ` ${normalize(address)} `;
  const normalizedFragment = ` ${normalize(fragment)} `;
  return normalizedAddress.includes(normalizedFragment);
}

export async function persistPendingAiOrder(
  client: PoolClient,
  draft: PendingAiOrderDraft,
): Promise<string> {
  if (draft.order.items.length === 0) throw new Error("ai_order_requires_lines");
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO orders
       (source, source_order_id, conversation_id, status, customer_name,
        customer_phone, delivery_address, page, total_amount, currency, channel,
        created_by_type, created_by_id, occurred_at)
     VALUES ('F', $1, $2, 'pending_approval', $3, $4, $5, $6, $7, 'MDL',
             'meta', 'ai', 'ai-order-approval', $8)
     ON CONFLICT (source, source_order_id) DO NOTHING
     RETURNING id`,
    [
      draft.sourceOrderId,
      draft.conversationId,
      draft.order.customerName,
      draft.order.phone,
      draft.order.address,
      draft.order.page ?? "Skin Look",
      draft.order.totalAmount,
      draft.order.createdAt,
    ],
  );
  const orderId = inserted.rows[0]?.id;
  if (orderId === undefined) {
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM orders
       WHERE source = 'F' AND source_order_id = $1
       FOR UPDATE`,
      [draft.sourceOrderId],
    );
    const existingOrderId = existing.rows[0]?.id;
    if (existingOrderId === undefined) throw new Error("pending_ai_order_replay_not_found");
    return existingOrderId;
  }

  for (const item of draft.order.items) {
    await client.query(
      `INSERT INTO order_lines
         (order_id, sku, product_name, quantity, unit_price, offer_total)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [orderId, item.sku, item.productName, item.quantity, item.unitPrice, item.offerTotal],
    );
  }
  return orderId;
}

export async function queueAutomaticAiOrderRegistration(
  client: PoolClient,
  orderId: string,
): Promise<boolean> {
  const approved = await client.query<{ id: string }>(
    `UPDATE orders
     SET status='approved', updated_at=now()
     WHERE id=$1
       AND status='pending_approval'
       AND EXISTS (
         SELECT 1 FROM runtime_switches
         WHERE key='AI_INREGISTREAZA_COMENZI' AND enabled=true
       )
     RETURNING id`,
    [orderId],
  );
  if (approved.rows[0] === undefined) return false;

  await client.query(
    `INSERT INTO jobs (job_type, payload, effect_key)
     VALUES ('WRITE_ORDER', jsonb_build_object('orderId', $1::text), $2)
     ON CONFLICT (effect_key) DO NOTHING`,
    [orderId, `write-order:${orderId}`],
  );
  await client.query(
    `INSERT INTO audit_log
       (actor_type, actor_id, action, entity_type, entity_id)
     VALUES ('ai', 'ai-seller-live', 'order_auto_approved', 'order', $1)`,
    [orderId],
  );
  return true;
}

function hasNameAndSurname(value: string): boolean {
  return value.trim().split(/\s+/u).filter((part) => /\p{L}/u.test(part)).length >= 2;
}
