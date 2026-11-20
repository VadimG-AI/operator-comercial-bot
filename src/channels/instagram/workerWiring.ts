export type InstagramWorkerConfig = {
  pageId: string;
  businessId: string;
  pageAccessTokenFile: string;
  graphVersion: string;
};

export type InstagramGraphConfig = {
  pageId: string;
  businessId: string;
  pageAccessToken: string;
  graphVersion: string;
};

export function createInstagramWorkerWiring<Client, ConversationReader>(
  config: InstagramWorkerConfig | undefined,
  dependencies: {
    readPageToken(tokenFile: string): string;
    createClient(config: Pick<InstagramGraphConfig, "pageId" | "pageAccessToken" | "graphVersion">): Client;
    createConversationReader(config: InstagramGraphConfig): ConversationReader;
  },
): {
  graphConfig: InstagramGraphConfig;
  client: Client;
  conversationReader: ConversationReader;
} | undefined {
  if (config === undefined) return undefined;

  const graphConfig: InstagramGraphConfig = {
    pageId: config.pageId,
    businessId: config.businessId,
    pageAccessToken: dependencies.readPageToken(config.pageAccessTokenFile),
    graphVersion: config.graphVersion,
  };

  return {
    graphConfig,
    client: dependencies.createClient({
      pageId: graphConfig.pageId,
      pageAccessToken: graphConfig.pageAccessToken,
      graphVersion: graphConfig.graphVersion,
    }),
    conversationReader: dependencies.createConversationReader(graphConfig),
  };
}

export function shouldCreateOutboundService(options: {
  sendPulseConfigured: boolean;
  metaConfigured: boolean;
  instagramConfigured: boolean;
  aiResponds: boolean;
  sendMode: "off" | "shadow" | "approval" | "live";
}): boolean {
  return options.sendPulseConfigured ||
    options.metaConfigured ||
    (options.instagramConfigured &&
      options.aiResponds &&
      (options.sendMode === "approval" || options.sendMode === "live"));
}
