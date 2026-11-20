import type { JobRecord, JobRepository } from "../queue/types.js";

export type WorkerOptions = {
  repository: JobRepository;
  workerId: string;
  leaseSeconds: number;
  pollIntervalMs: number;
  handler: (job: JobRecord) => Promise<string | undefined>;
};

const retryDelayByAttemptMs = [30_000, 5 * 60_000, 30 * 60_000] as const;

export class DeferredJobError extends Error {
  constructor(readonly retryAt: Date) {
    super("Job is not due yet");
    this.name = "DeferredJobError";
  }
}

export function errorCodeFor(error: unknown): string {
  if (typeof error !== "object" || error === null) return "UNKNOWN_ERROR";
  if (error instanceof DeferredJobError) return "JOB_NOT_DUE";
  const candidate = error as { message?: unknown; name?: unknown; status?: unknown };
  if (candidate.message === "openai_structured_output_missing") {
    return "openai_structured_output_missing";
  }
  if (
    typeof candidate.status === "number" &&
    Number.isInteger(candidate.status) &&
    candidate.status >= 100 &&
    candidate.status <= 599
  ) {
    return `HTTP_${candidate.status}`;
  }
  if (
    typeof candidate.name === "string" &&
    candidate.name !== "Error" &&
    /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(candidate.name)
  ) {
    return candidate.name;
  }
  return "UNCLASSIFIED_ERROR";
}

function waitForNextPoll(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const timeout = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timeout);
        resolve();
      },
      { once: true },
    );
  });
}

function retryAtForAttempt(attempt: number, now: Date): Date {
  const index = Math.max(0, Math.min(attempt - 1, retryDelayByAttemptMs.length - 1));
  const delay = retryDelayByAttemptMs[index] ?? retryDelayByAttemptMs[0];
  return new Date(now.getTime() + delay);
}

export async function runWorker(
  options: WorkerOptions,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    const job = await options.repository.claimNextJob(
      options.workerId,
      new Date(),
      options.leaseSeconds,
    );

    if (job === null) {
      await waitForNextPoll(options.pollIntervalMs, signal);
      continue;
    }

    try {
      const receipt = await options.handler(job);
      await options.repository.completeJob(job.id, receipt);
    } catch (error) {
      const retryAt = error instanceof DeferredJobError
        ? error.retryAt
        : retryAtForAttempt(job.attempts, new Date());
      await options.repository.failJob(
        job.id,
        errorCodeFor(error),
        retryAt,
      );
    }
  }
}
