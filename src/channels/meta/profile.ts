import type { MetaGraphClientConfig } from "./client.js";

export type MetaProfileChannel = "messenger" | "instagram" | undefined;

type MetaProfileOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

export async function fetchMetaProfileName(
  config: MetaGraphClientConfig,
  contactId: string,
  channel: MetaProfileChannel,
  options: MetaProfileOptions = {},
): Promise<string | undefined> {
  const normalizedId = contactId.trim();
  if (normalizedId.length === 0) return undefined;
  const url = new URL(
    `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(normalizedId)}`,
  );
  url.searchParams.set(
    "fields",
    channel === "instagram" ? "name,username" : "name,first_name,last_name",
  );
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  try {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const headers = {
      Authorization: `Bearer ${config.pageAccessToken.trim()}`,
      Accept: "application/json",
    };
    const response = await fetchImpl(url, {
      headers,
      signal: controller.signal,
    });
    if (response.ok) {
      const directName = profileNameFrom(await response.json());
      if (directName !== undefined) return directName;
    }

    // Page tokens commonly expose the customer's name through the conversation
    // participants edge even when the direct PSID profile edge is unavailable.
    const conversationsUrl = new URL(
      `https://graph.facebook.com/${config.graphVersion}/${config.pageId}/conversations`,
    );
    conversationsUrl.searchParams.set("platform", channel === "instagram" ? "instagram" : "messenger");
    conversationsUrl.searchParams.set("user_id", normalizedId);
    conversationsUrl.searchParams.set("fields", "participants{id,name,username}");
    const conversationsResponse = await fetchImpl(conversationsUrl, {
      headers,
      signal: controller.signal,
    });
    if (!conversationsResponse.ok) return undefined;
    const document = (await conversationsResponse.json()) as {
      data?: Array<{
        participants?: {
          data?: Array<{ id?: unknown; name?: unknown; username?: unknown }>;
        };
      }>;
    };
    const participants = document.data?.[0]?.participants?.data ?? [];
    const customer = participants.find((participant) => String(participant.id) === normalizedId)
      ?? participants.find((participant) => String(participant.id) !== config.pageId);
    return profileNameFrom(customer);
  } finally {
    clearTimeout(timeout);
  }
}

function profileNameFrom(profile: unknown): string | undefined {
  const value = profile as {
    name?: unknown;
    first_name?: unknown;
    last_name?: unknown;
    username?: unknown;
  } | null;
  if (value === null || value === undefined) return undefined;
  const fullName = typeof value.name === "string" ? value.name.trim() : "";
  if (fullName.length > 0) return fullName;
  const firstName = typeof value.first_name === "string" ? value.first_name.trim() : "";
  const lastName = typeof value.last_name === "string" ? value.last_name.trim() : "";
  const joined = [firstName, lastName].filter((part) => part.length > 0).join(" ");
  if (joined.length > 0) return joined;
  const username = typeof value.username === "string" ? value.username.trim() : "";
  return username.length > 0 ? username : undefined;
}
