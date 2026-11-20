import type { Pool } from "pg";

import type { JobRecord, JobRepository, NewJob } from "./types.js";

type JobRow = {
  id: string;
  job_type: string;
  state: JobRecord["state"];
  payload: unknown;
  attempts: number;
  next_attempt_at: Date;
  locked_by: string | null;
  locked_until: Date | null;
  effect_key: string;
  effect_receipt: string | null;
  last_error_code: string | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
};

function mapJob(row: JobRow): JobRecord {
  return {
    id: row.id,
    jobType: row.job_type,
    state: row.state,
    payload: row.payload,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lockedBy: row.locked_by,
    lockedUntil: row.locked_until,
    effectKey: row.effect_key,
    effectReceipt: row.effect_receipt,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function requireJob(row: JobRow | undefined, action: string): JobRecord {
  if (row === undefined) {
    throw new Error(`${action} returned no job`);
  }
  return mapJob(row);
}

export function createJobRepository(pool: Pool): JobRepository {
  return {
    async enqueueJob(input: NewJob) {
      const result = await pool.query<JobRow>(
        `INSERT INTO jobs
           (job_type, payload, effect_key, next_attempt_at)
         VALUES ($1, $2::jsonb, $3, $4)
         ON CONFLICT (effect_key)
         DO UPDATE SET effect_key = jobs.effect_key
         RETURNING *`,
        [
          input.jobType,
          JSON.stringify(input.payload),
          input.effectKey,
          input.nextAttemptAt ?? new Date(),
        ],
      );
      return requireJob(result.rows[0], "enqueueJob");
    },

    async claimNextJob(workerId, now, leaseSeconds) {
      const result = await pool.query<JobRow>(
        `WITH candidate AS (
           SELECT id
           FROM jobs
           WHERE attempts < 3
             AND (
               (state = 'queued' AND next_attempt_at <= $2)
               OR (state = 'running' AND locked_until <= $2)
             )
           ORDER BY next_attempt_at, created_at, id
           FOR UPDATE SKIP LOCKED
           LIMIT 1
         )
         UPDATE jobs AS job
         SET state = 'running',
             attempts = job.attempts + 1,
             locked_by = $1,
             locked_until = $2 + ($3 * interval '1 second'),
             updated_at = $2
         FROM candidate
         WHERE job.id = candidate.id
         RETURNING job.*`,
        [workerId, now, leaseSeconds],
      );
      const row = result.rows[0];
      return row === undefined ? null : mapJob(row);
    },

    async completeJob(jobId, effectReceipt) {
      const result = await pool.query(
        `UPDATE jobs
         SET state = 'succeeded',
             effect_receipt = $2,
             locked_by = NULL,
             locked_until = NULL,
             completed_at = now(),
             updated_at = now()
         WHERE id = $1 AND state = 'running'`,
        [jobId, effectReceipt ?? null],
      );
      if (result.rowCount !== 1) {
        throw new Error(`Running job not found for completion: ${jobId}`);
      }
    },

    async failJob(jobId, errorCode, retryAt) {
      const result = await pool.query(
        `UPDATE jobs
         SET state = CASE
               WHEN $2 = 'JOB_NOT_DUE' AND $3::timestamptz IS NOT NULL THEN 'queued'
               WHEN attempts >= 3 OR $3::timestamptz IS NULL THEN 'failed'
               ELSE 'queued'
             END,
             attempts = CASE
               WHEN $2 = 'JOB_NOT_DUE' AND $3::timestamptz IS NOT NULL
                 THEN GREATEST(attempts - 1, 0)
               ELSE attempts
             END,
             last_error_code = $2,
             next_attempt_at = COALESCE($3::timestamptz, next_attempt_at),
             locked_by = NULL,
             locked_until = NULL,
             updated_at = now()
         WHERE id = $1 AND state = 'running'`,
        [jobId, errorCode, retryAt],
      );
      if (result.rowCount !== 1) {
        throw new Error(`Running job not found for failure: ${jobId}`);
      }
    },
  };
}

export type { JobRecord, JobRepository, NewJob } from "./types.js";
