import { deleteStencilObjects } from "./platform";

/**
 * In-memory job store. There is no database: a job lives on this server only while the guest's
 * browser is waiting for it and downloading the finished images into its own IndexedDB. Finished
 * jobs are forgotten after STENCIL_JOB_TTL_MINUTES (default 60), together with their images.
 *
 * Because nothing is shared between processes, run exactly one server instance.
 */

export type StencilJobStatus =
  "queued" | "generating" | "processing" | "ready" | "failed";

export type StencilJobRow = {
  id: string;
  /** SHA-256 of the guest's capability token; the token itself is never stored. */
  tokenHash: string;
  clientId: string;
  requestId: string | null;
  concept: string;
  style: "fine_line" | "traditional" | "geometric" | "cyber";
  medium: "blackwork" | "jagua" | "twotone";
  prompt: string;
  status: StencilJobStatus;
  stage: string;
  progress: number;
  error: string | null;
  workerId: string | null;
  startedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type InsertStencilJob = Omit<
  StencilJobRow,
  | "requestId"
  | "status"
  | "stage"
  | "progress"
  | "error"
  | "workerId"
  | "startedAt"
  | "createdAt"
  | "updatedAt"
> &
  Partial<
    Pick<
      StencilJobRow,
      | "requestId"
      | "status"
      | "stage"
      | "progress"
      | "error"
      | "workerId"
      | "startedAt"
    >
  >;

export type StencilOptionRow = {
  id: string;
  jobId: string;
  optionIndex: number;
  originalStorageKey: string;
  stencilStorageKey: string;
  svgStorageKey: string | null;
  width: number;
  height: number;
  mirrored: boolean;
  createdAt: Date;
};

export type InsertStencilOption = Omit<
  StencilOptionRow,
  "createdAt" | "svgStorageKey" | "mirrored"
> &
  Partial<Pick<StencilOptionRow, "svgStorageKey" | "mirrored">>;

const ACTIVE_STATUSES: readonly StencilJobStatus[] = [
  "generating",
  "processing",
];

const jobs = new Map<string, StencilJobRow>();
const optionsByJob = new Map<string, StencilOptionRow[]>();

function ttlMs(): number {
  const minutes = Number(process.env.STENCIL_JOB_TTL_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 60) * 60_000;
}

/** Drops finished jobs (and their images) that are older than the TTL. Active jobs are kept. */
export function sweepExpiredStencilJobs(now = Date.now()): number {
  const limit = ttlMs();
  let removed = 0;
  for (const job of jobs.values()) {
    const finished = job.status === "ready" || job.status === "failed";
    if (finished && now - job.updatedAt.getTime() > limit) {
      forget(job.id);
      removed += 1;
    }
  }
  return removed;
}

function forget(id: string): void {
  jobs.delete(id);
  optionsByJob.delete(id);
  deleteStencilObjects(`stencils/${id}/`);
}

/**
 * Deletes a finished job and its files at once (the browser calls this as soon as it has saved
 * them). A job that is still being drawn is kept, so the worker never writes into a deleted job.
 */
export async function deleteFinishedStencilJob(
  id: string,
): Promise<"deleted" | "active" | "missing"> {
  const job = jobs.get(id);
  if (!job) return "missing";
  if (job.status !== "ready" && job.status !== "failed") return "active";
  forget(id);
  return "deleted";
}

function update(id: string, changes: Partial<StencilJobRow>): void {
  const job = jobs.get(id);
  if (!job) return;
  jobs.set(id, { ...job, ...changes, updatedAt: new Date() });
}

export async function findStencilJob(
  id: string,
): Promise<StencilJobRow | undefined> {
  const job = jobs.get(id);
  return job ? { ...job } : undefined;
}

export async function findStencilJobByRequest(
  clientId: string,
  requestId: string,
): Promise<StencilJobRow | undefined> {
  for (const job of jobs.values()) {
    if (job.clientId === clientId && job.requestId === requestId)
      return { ...job };
  }
  return undefined;
}

export async function insertStencilJob(job: InsertStencilJob): Promise<void> {
  sweepExpiredStencilJobs();
  if (jobs.has(job.id)) throw new Error("duplicate_job_id");
  if (
    job.requestId &&
    (await findStencilJobByRequest(job.clientId, job.requestId))
  )
    throw new Error("duplicate_request");
  const now = new Date();
  jobs.set(job.id, {
    requestId: null,
    status: "queued",
    stage: "Queued",
    progress: 0,
    error: null,
    workerId: null,
    startedAt: null,
    ...job,
    createdAt: now,
    updatedAt: now,
  });
}

export async function countClientActiveJobs(clientId: string): Promise<number> {
  let total = 0;
  for (const job of jobs.values()) {
    if (job.clientId === clientId && ACTIVE_STATUSES.includes(job.status))
      total += 1;
  }
  return total;
}

export async function markJobGenerating(
  id: string,
  workerId: string,
): Promise<void> {
  update(id, {
    status: "generating",
    stage: "Creating AI designs",
    progress: 12,
    workerId,
    startedAt: new Date(),
    error: null,
  });
}

export async function markJobProcessing(id: string): Promise<void> {
  update(id, {
    status: "processing",
    stage: "Preparing stencil files",
    progress: 58,
  });
}

export async function markJobFailed(id: string, error: string): Promise<void> {
  update(id, {
    status: "failed",
    stage: "Failed",
    progress: 100,
    error,
    workerId: null,
  });
}

export async function saveReadyStencilOptions(
  jobId: string,
  options: InsertStencilOption[],
  readyPrompt?: string,
): Promise<void> {
  const now = new Date();
  optionsByJob.set(
    jobId,
    options.map((option) => ({
      svgStorageKey: null,
      mirrored: true,
      ...option,
      createdAt: now,
    })),
  );
  update(jobId, {
    status: "ready",
    stage: "Ready for preview",
    progress: 100,
    workerId: null,
    error: null,
    ...(readyPrompt ? { prompt: readyPrompt } : {}),
  });
}

export async function listStencilOptions(
  jobId: string,
): Promise<StencilOptionRow[]> {
  return [...(optionsByJob.get(jobId) ?? [])].sort(
    (left, right) => left.optionIndex - right.optionIndex,
  );
}

export async function listQueuedStencilJobs(
  limit = 100,
): Promise<StencilJobRow[]> {
  return [...jobs.values()]
    .filter((job) => job.status === "queued")
    .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime())
    .slice(0, limit);
}

/**
 * Memory starts empty on every boot, so there is never an orphaned job to fail. Kept so the
 * worker start-up sequence stays the same.
 */
export async function failOrphanedInProcessStencilJobs(): Promise<number> {
  let failed = 0;
  for (const job of jobs.values()) {
    if (ACTIVE_STATUSES.includes(job.status)) {
      update(job.id, {
        status: "failed",
        stage: "Failed",
        progress: 100,
        error:
          "Your AI tattoo ideas did not finish. Please create a new request to retry.",
        workerId: null,
      });
      failed += 1;
    }
  }
  return failed;
}

/** Test helper: forgets every job. */
export function resetStencilJobStore(): void {
  jobs.clear();
  optionsByJob.clear();
}
