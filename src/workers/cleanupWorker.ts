import type { SendPulseAudienceClient, SendPulseAudienceUsage } from "../channels/sendpulse/audienceClient.js";
import {
  evaluateCleanupCandidate,
  usageAction,
  type CleanupCandidate,
} from "../control/sendPulseCleanup.js";

export type CleanupReport = {
  id: string;
  mode: "dry-run" | "execute";
  createdAt: Date;
  usage: SendPulseAudienceUsage;
  eligibleProviderIds: string[];
  deletedProviderIds: string[];
  decisions?: Array<{ providerContactId: string; eligible: boolean; reasons: string[] }>;
};

type UnsavedCleanupReport = Omit<CleanupReport, "id">;

export type CleanupStore = {
  selectCandidates(): Promise<CleanupCandidate[]>;
  cleanupEnabled(): Promise<boolean>;
  productionDeletionApproved(): Promise<boolean>;
  latestDryRun(): Promise<CleanupReport | null>;
  saveReport(report: UnsavedCleanupReport): Promise<CleanupReport>;
};

export function createCleanupWorker(options: {
  now?: () => Date;
  client: SendPulseAudienceClient;
  store: CleanupStore;
}) {
  const now = options.now ?? (() => new Date());
  return {
    async runSendPulseCleanup(mode: "dry-run" | "execute"): Promise<CleanupReport> {
      const currentTime = now();
      if (mode === "execute") {
        const [enabled, approved, dryRun] = await Promise.all([
          options.store.cleanupEnabled(),
          options.store.productionDeletionApproved(),
          options.store.latestDryRun(),
        ]);
        const fresh =
          dryRun !== null &&
          currentTime.getTime() - dryRun.createdAt.getTime() <= 24 * 60 * 60 * 1_000;
        if (!enabled || !approved || !fresh) {
          throw new Error("SendPulse deletion is not authorized");
        }
      }

      const usage = await options.client.getUsage();
      const candidates = await options.store.selectCandidates();
      const decisions = candidates.map((candidate) => ({
        providerContactId: candidate.providerContactId,
        ...evaluateCleanupCandidate(candidate, currentTime),
      }));
      const eligibleProviderIds =
        usageAction(usage) === "cleanup"
          ? decisions.filter((decision) => decision.eligible).map((decision) => decision.providerContactId)
          : [];
      const deletedProviderIds: string[] = [];

      if (mode === "execute") {
        const dryRun = await options.store.latestDryRun();
        const allowed = new Set(dryRun?.eligibleProviderIds ?? []);
        for (const providerId of eligibleProviderIds) {
          if (!allowed.has(providerId)) continue;
          await options.client.deleteContact(providerId, true);
          deletedProviderIds.push(providerId);
        }
      }

      return options.store.saveReport({
        mode,
        createdAt: currentTime,
        usage,
        eligibleProviderIds,
        deletedProviderIds,
        decisions,
      });
    },
  };
}
