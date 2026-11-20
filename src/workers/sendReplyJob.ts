import type { OutboundService } from "../channels/sendpulse/outboundService.js";
import type { JobRecord } from "../queue/types.js";

function replyIdFor(job: JobRecord): string {
  if (job.jobType !== "SEND_REPLY") throw new Error(`Unsupported job type: ${job.jobType}`);
  const replyId =
    typeof job.payload === "object" &&
    job.payload !== null &&
    !Array.isArray(job.payload)
      ? (job.payload as Record<string, unknown>).replyId
      : undefined;
  if (typeof replyId !== "string" || replyId.trim().length === 0) {
    throw new Error("Invalid SEND_REPLY payload: replyId must be non-empty");
  }
  return replyId.trim();
}

export function createSendReplyJobHandler(
  outbound: OutboundService,
  enabled: () => Promise<boolean> = async () => true,
) {
  return async (job: JobRecord): Promise<string> => {
    const replyId = replyIdFor(job);
    if (!(await enabled())) return `send-reply:suppressed:${replyId}`;
    const result = await outbound.sendPreparedReply(replyId);
    if (result === "retry") throw new Error("SendPulse reply requires retry");
    return `send-reply:${result}:${replyId}`;
  };
}
