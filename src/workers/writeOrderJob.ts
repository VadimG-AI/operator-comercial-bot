import type { RegistrationResult } from "../orders/orderService.js";
import type { JobRecord } from "../queue/types.js";
import { DeferredJobError } from "./runWorker.js";

type Dependencies = {
  staticEnabled: boolean;
  runtimeSwitch: () => Promise<boolean>;
  registerOrder: (orderId: string) => Promise<RegistrationResult>;
  escalateStuckWrite?: (orderId: string, code: string) => Promise<boolean>;
  now?: () => Date;
};

// După atâta timp de eșecuri „retry” comanda trece la operator în loc să reîncerce la nesfârșit.
export const WRITE_ORDER_RETRY_WINDOW_MS = 30 * 60_000;

function orderIdFor(job: JobRecord): string {
  if (job.jobType !== "WRITE_ORDER") {
    throw new Error(`Unsupported job type: ${job.jobType}`);
  }
  if (
    typeof job.payload !== "object" ||
    job.payload === null ||
    Array.isArray(job.payload)
  ) {
    throw new Error("Invalid WRITE_ORDER payload: expected an object");
  }
  const orderId = (job.payload as Record<string, unknown>).orderId;
  if (typeof orderId !== "string" || orderId.trim().length === 0) {
    throw new Error("Invalid WRITE_ORDER payload: orderId must be non-empty");
  }
  return orderId.trim();
}

export function createWriteOrderJobHandler({
  staticEnabled,
  runtimeSwitch,
  registerOrder,
  escalateStuckWrite,
  now = () => new Date(),
}: Dependencies) {
  return async (job: JobRecord): Promise<string> => {
    const orderId = orderIdFor(job);
    if (!staticEnabled || !(await runtimeSwitch())) {
      throw new DeferredJobError(new Date(Date.now() + 30_000));
    }
    const result = await registerOrder(orderId);
    if (result === "retry") {
      if (
        escalateStuckWrite !== undefined &&
        now().getTime() - job.createdAt.getTime() >= WRITE_ORDER_RETRY_WINDOW_MS &&
        await escalateStuckWrite(orderId, "sheet_write_retry_exhausted")
      ) {
        return `write-order:needs_operator:${orderId}`;
      }
      throw new DeferredJobError(new Date(now().getTime() + 30_000));
    }
    return `write-order:${result}:${orderId}`;
  };
}
