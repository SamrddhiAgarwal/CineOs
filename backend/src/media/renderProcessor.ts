/**
 * BullMQ render job processor (worker process).
 *
 * Progress flows worker → job.updateProgress() → Redis → QueueEvents in the API → Socket.IO,
 * and is mirrored to MongoDB so a page reload shows the same state.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { UnrecoverableError, type Job } from "bullmq";
import { MediaRenderModel } from "../models/MediaRender.js";
import type { RenderJobData } from "../queue/renderQueue.js";
import { logger } from "../utils/logger.js";
import { MediaToolMissingError } from "./ffmpeg.js";
import { runRenderPipeline } from "./renderPipeline.js";
import { TMP_DIR, fileExists, toAbsolute } from "./storage.js";

export interface RenderProgressData {
  renderId: string;
  projectId: string;
  stage: string;
  progress: number;
}

/** Remove scratch dirs from earlier (crashed) attempts of this render. */
async function removeOldAttempts(renderId: string): Promise<void> {
  const entries = await fs.readdir(TMP_DIR).catch(() => [] as string[]);
  await Promise.all(
    entries.filter((n) => n.startsWith(`${renderId}-`)).map((n) => fs.rm(path.join(TMP_DIR, n), { recursive: true, force: true })),
  );
}

export async function processRenderJob(job: Job<RenderJobData>): Promise<void> {
  const { renderId, projectId } = job.data;
  const render = await MediaRenderModel.findById(renderId);
  if (!render) throw new UnrecoverableError(`Render ${renderId} no longer exists.`);

  // Idempotency: a re-delivered job for a finished render must not render again.
  if (render.status === "completed" && render.output && (await fileExists(toAbsolute(render.output.path)))) {
    logger.info(`[render] ${renderId} already completed; skipping duplicate job`);
    return;
  }

  const attempt = job.attemptsMade + 1;
  const maxAttempts = job.opts.attempts ?? 1;
  const started = Date.now();
  await removeOldAttempts(renderId);
  await MediaRenderModel.updateOne(
    { _id: renderId },
    { $set: { status: "rendering", stage: "starting", progress: 0, attempts: attempt, error: null, startedAt: new Date(started) } },
  );
  logger.info(`[render] ${render.kind} v${render.version} (${renderId}) started, attempt ${attempt}/${maxAttempts}`);

  // Serialise progress side effects so none can land after the final status write.
  let chain: Promise<unknown> = Promise.resolve();
  let lastPct = -1;
  let lastStage = "";
  let lastDbPct = -1;
  const report = (stage: string, fraction: number) => {
    const pct = Math.min(100, Math.round(fraction * 100));
    if (pct === lastPct && stage === lastStage) return;
    const stageChanged = stage !== lastStage;
    lastPct = pct;
    lastStage = stage;
    const data: RenderProgressData = { renderId, projectId, stage, progress: pct };
    const writeDb = stageChanged || pct - lastDbPct >= 5;
    if (writeDb) lastDbPct = pct;
    chain = chain.then(async () => {
      await job.updateProgress(data as unknown as object).catch(() => undefined);
      if (writeDb) {
        await MediaRenderModel.updateOne({ _id: renderId, status: "rendering" }, { $set: { stage, progress: pct } }).catch(() => undefined);
      }
    });
  };

  try {
    const result = await runRenderPipeline(
      {
        renderId,
        projectId,
        kind: render.kind,
        titles: render.titles,
        inputs: render.toObject().inputs,
        audio: render.audio,
      },
      attempt,
      report,
    );
    await chain;
    const renderSeconds = Math.round((Date.now() - started) / 100) / 10;
    await MediaRenderModel.updateOne(
      { _id: renderId },
      {
        $set: {
          status: "completed",
          stage: "completed",
          progress: 100,
          inputs: result.inputs,
          audio: result.audio,
          output: result.output,
          error: null,
          completedAt: new Date(),
          renderSeconds,
        },
      },
    );
    logger.info(
      `[render] ${render.kind} v${render.version} (${renderId}) completed in ${renderSeconds}s → ${result.output.path} ` +
        `(${result.output.durationSeconds}s, ${(result.output.sizeBytes / 1e6).toFixed(2)} MB)`,
    );
  } catch (err) {
    await chain;
    const message = err instanceof Error ? err.message : String(err);
    const unrecoverable = err instanceof MediaToolMissingError || err instanceof UnrecoverableError;
    const final = unrecoverable || attempt >= maxAttempts;
    await MediaRenderModel.updateOne(
      { _id: renderId },
      {
        $set: final
          ? { status: "failed", stage: "failed", error: message, completedAt: new Date() }
          : { status: "queued", stage: `retrying after error (attempt ${attempt}/${maxAttempts} failed)`, error: message },
      },
    );
    logger.error(`[render] ${renderId} attempt ${attempt}/${maxAttempts} failed${final ? " permanently" : ""}: ${message}`);
    if (unrecoverable) throw new UnrecoverableError(message);
    throw err;
  }
}
