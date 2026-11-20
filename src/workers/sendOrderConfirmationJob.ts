import type { JobRecord } from "../queue/types.js";

function orderIdFor(job: JobRecord): string {
  if (job.jobType !== "SEND_ORDER_CONFIRMATION") {
    throw new Error(`Unsupported job type: ${job.jobType}`);
  }
  const orderId =
    typeof job.payload === "object" &&
    job.payload !== null &&
    !Array.isArray(job.payload)
      ? (job.payload as Record<string, unknown>).orderId
      : undefined;
  if (typeof orderId !== "string" || orderId.trim().length === 0) {
    throw new Error(
      "Invalid SEND_ORDER_CONFIRMATION payload: orderId must be non-empty",
    );
  }
  return orderId.trim();
}

export function createSendOrderConfirmationJobHandler(_options: {
  staticEnabled: boolean;
}) {
  return async (job: JobRecord): Promise<string> => {
    const orderId = orderIdFor(job);
    return `send-order-confirmation:pending-manual:${orderId}`;
  };
}
