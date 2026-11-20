export type JobState = "queued" | "running" | "succeeded" | "failed";

export type NewJob = {
  jobType: string;
  payload: unknown;
  effectKey: string;
  nextAttemptAt?: Date;
};

export type GenerateShadowReviewJobPayload =
  | {
      conversationId: string;
      generation: number;
      replacementKnowledgeVersion?: string;
    }
  | { inboundMessageId: string };

export type JobRecord = {
  id: string;
  jobType: string;
  state: JobState;
  payload: unknown;
  attempts: number;
  nextAttemptAt: Date;
  lockedBy: string | null;
  lockedUntil: Date | null;
  effectKey: string;
  effectReceipt: string | null;
  lastErrorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
};

export type JobRepository = {
  enqueueJob(input: NewJob): Promise<JobRecord>;
  claimNextJob(
    workerId: string,
    now: Date,
    leaseSeconds: number,
  ): Promise<JobRecord | null>;
  completeJob(jobId: string, effectReceipt?: string): Promise<void>;
  failJob(
    jobId: string,
    errorCode: string,
    retryAt: Date | null,
  ): Promise<void>;
};
