type PolicyMessage = {
  role: "customer" | "assistant" | "client" | "pagina";
  text: string;
};

export type DeliveryMethod = "courier" | "postal";

export type DeliveryPolicy = {
  deliveryMethod: DeliveryMethod;
  isTransnistria: boolean;
  requiresCustomerProvidedFullName: boolean;
  profileName?: string | null;
  unsupportedDeliveryMethod: boolean;
};

export type DeliveryPolicyContext = {
  deliveryMethod?: string | null;
  isTransnistria?: boolean;
  profileName?: string | null;
};

const POSTAL_DELIVERY =
  /(?:\b(?:prin|la|cu)\s+posta\b|\bofici(?:u|ul)\s+postal\b|\b(?:почт(?:ой|а|у)|на\s+почту|через\s+почту)\b)/iu;

const TRANSNISTRIA =
  /(?:\btransnistr(?:ia|iei|ean|eana|eni)\b|\b(?:приднестров(?:ье|ья)|пмр)\b|\b(?:tiraspol|тираспол|bender|benderi|tighina|бендер(?:ы)?|r[îâi]bni[țţt]a|рыбница|camenca|каменка|grigoriopol|григориополь|slobozia|слободзея|dnestrovsc|днестровск|sucleia|sukleia|суклея)\b)/iu;

const COURIER_DELIVERY = /\b(?:curier(?:ul)?|courier|курьер(?:ом|а)?)\b/iu;

function customerText(messages: readonly PolicyMessage[]): string {
  return messages
    .filter((message) => message.role === "customer" || message.role === "client")
    .map((message) => message.text)
    .join("\n")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLocaleLowerCase("ro-MD");
}

export function customerRequestedPostalDelivery(messages: readonly PolicyMessage[]): boolean {
  return POSTAL_DELIVERY.test(customerText(messages));
}

export function customerRequestedCourierDelivery(messages: readonly PolicyMessage[]): boolean {
  return COURIER_DELIVERY.test(customerText(messages));
}

export function customerIsInTransnistria(messages: readonly PolicyMessage[]): boolean {
  return TRANSNISTRIA.test(customerText(messages));
}

export function requiresCustomerProvidedFullName(messages: readonly PolicyMessage[]): boolean {
  return customerRequestedPostalDelivery(messages) || customerIsInTransnistria(messages);
}

export function resolveDeliveryPolicy(
  messages: readonly PolicyMessage[],
  context: DeliveryPolicyContext = {},
): DeliveryPolicy {
  const isTransnistria =
    context.isTransnistria ?? customerIsInTransnistria(messages);
  const messageMethod = customerRequestedPostalDelivery(messages)
    ? "postal"
    : customerRequestedCourierDelivery(messages)
      ? "courier"
      : undefined;
  const contextMethod = normalizeDeliveryMethod(context.deliveryMethod);
  const deliveryMethod =
    contextMethod ?? messageMethod ?? (isTransnistria ? "postal" : "courier");

  const policy: DeliveryPolicy = {
    deliveryMethod,
    isTransnistria,
    requiresCustomerProvidedFullName: deliveryMethod === "postal" || isTransnistria,
    unsupportedDeliveryMethod: isTransnistria && deliveryMethod !== "postal",
  };
  if (context.profileName !== undefined) policy.profileName = context.profileName;
  return policy;
}

function normalizeDeliveryMethod(value: string | null | undefined): DeliveryMethod | undefined {
  if (value === undefined || value === null) return undefined;
  const normalized = value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLocaleLowerCase("ro-MD");
  if (/post|pocht|почт/iu.test(normalized)) return "postal";
  if (/curier|courier|курьер/iu.test(normalized)) return "courier";
  return undefined;
}
