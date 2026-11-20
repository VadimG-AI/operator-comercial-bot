import type {
  SendPulseConversationReader,
  SendPulseHistoryMessage,
} from "../sendpulse/historyClient.js";
import type { MetaGraphClientConfig } from "./client.js";

type GraphMessage = {
  id?: unknown;
  from?: { id?: unknown };
  created_time?: unknown;
  message?: unknown;
  shares?: { data?: Array<{ link?: unknown }> };
};

export type MetaGraphHistoryOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  limit?: number;
};

// Mesajele trimise de pagină (răspunsuri automate, operatori, vânzătorul) în conversația clientului.
export async function fetchMetaPageMessages(
  config: MetaGraphClientConfig,
  contactId: string,
  options: MetaGraphHistoryOptions = {},
): Promise<SendPulseHistoryMessage[]> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const limit = options.limit ?? 25;
  const pageAccessToken = config.pageAccessToken.trim();
  const url = new URL(
    `https://graph.facebook.com/${config.graphVersion}/${config.pageId}/conversations`,
  );
  url.searchParams.set("platform", "messenger");
  url.searchParams.set("user_id", contactId);
  url.searchParams.set("fields", `messages.limit(${limit}){id,from,created_time,message,shares}`);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${pageAccessToken}`, Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Meta conversation read failed: ${response.status}`);
    const document = (await response.json()) as {
      data?: Array<{ messages?: { data?: GraphMessage[] } }>;
    };
    const messages = document.data?.[0]?.messages?.data ?? [];
    return messages.flatMap((message) => {
      const occurredAt = new Date(String(message.created_time));
      if (
        typeof message.id !== "string" ||
        String(message.from?.id) !== config.pageId ||
        !Number.isFinite(occurredAt.getTime())
      ) {
        return [];
      }
      const sharedLinks = (message.shares?.data ?? []).flatMap((share) => {
        if (typeof share.link !== "string") return [];
        try {
          const shared = new URL(share.link);
          const target = shared.hostname === "l.facebook.com"
            ? shared.searchParams.get("u") ?? shared.searchParams.get("href")
            : shared.toString();
          if (target === null) return [];
          const landing = new URL(target);
          return landing.protocol === "https:" ? [landing.toString()] : [];
        } catch {
          return [];
        }
      });
      const body = [
        ...(typeof message.message === "string" ? [message.message] : []),
        ...sharedLinks.map((link) => `Link produs: ${link}`),
      ].join("\n");
      return [
        {
          id: `graph:${message.id}`,
          providerMessageId: message.id,
          ...(body.length > 0 ? { text: body } : {}),
          occurredAt,
          direction: "outbound" as const,
          hasAttachments: false,
        },
      ];
    });
  } finally {
    clearTimeout(timeout);
  }
}

// Răspunsurile automate din șabloanele reclamelor nu vin ca ecou prin webhook. Pagina le
// vede însă în conversație, așa că verificarea de dinainte de trimitere citește din Graph
// mesajele paginii și le adaugă la istoria din baza proprie. Mesajele clientului rămân cele
// din bază; dacă Graph nu răspunde, rămâne doar istoria locală.
export function createMetaGraphConversationReader(
  config: MetaGraphClientConfig,
  localReader: SendPulseConversationReader,
  options: MetaGraphHistoryOptions = {},
): SendPulseConversationReader {
  return {
    async getConversationHistory(contactId) {
      const local = await localReader.getConversationHistory(contactId);
      if (local === undefined) return undefined;
      let fromPage: SendPulseHistoryMessage[];
      try {
        fromPage = await fetchMetaPageMessages(config, contactId, options);
      } catch {
        return local;
      }
      const known = new Set(
        local.messages.flatMap((message) =>
          message.providerMessageId === undefined ? [] : [message.providerMessageId],
        ),
      );
      const messages = [
        ...local.messages,
        ...fromPage.filter((message) => !known.has(message.providerMessageId!)),
      ].sort((left, right) => right.occurredAt.getTime() - left.occurredAt.getTime());
      return { messages, complete: local.complete };
    },
  };
}
