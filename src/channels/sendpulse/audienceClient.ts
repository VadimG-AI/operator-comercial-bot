export type SendPulseAudienceUsage = { used: number; limit: number };

export type SendPulseAudienceClient = {
  getUsage(): Promise<SendPulseAudienceUsage>;
  deleteContact(id: string, allowResubscribe: true): Promise<void>;
};
