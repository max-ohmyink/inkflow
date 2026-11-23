import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  deleteFinishedStencilJob,
  findStencilJob,
  insertStencilJob,
  listStencilOptions,
  markJobGenerating,
  resetStencilJobStore,
  saveReadyStencilOptions,
  sweepExpiredStencilJobs,
} from "../server/stencils/repository";
import {
  getStencilObject,
  putStencilObject,
} from "../server/stencils/platform";
import { registerStencilRoutes } from "../server/stencils/routes";
import { hashCapabilityToken } from "../server/stencils/service";

const ID = "11111111-2222-4333-8444-555555555555";
const TOKEN = "a".repeat(64);
const KEY = `stencils/${ID}/0-original.png`;

async function readyJob() {
  await insertStencilJob({
    id: ID,
    tokenHash: hashCapabilityToken(TOKEN),
    clientId: "device",
    concept: "cat",
    style: "fine_line",
    medium: "blackwork",
    prompt: "{}",
  });
  await putStencilObject(KEY, Buffer.from("png"), "image/png");
  await saveReadyStencilOptions(ID, [
    {
      id: "option-0",
      jobId: ID,
      optionIndex: 0,
      originalStorageKey: KEY,
      stencilStorageKey: KEY,
      width: 10,
      height: 10,
    },
  ]);
}

async function withServer(run: (origin: string) => Promise<void>) {
  const app = express();
  registerStencilRoutes(app);
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

afterEach(() => resetStencilJobStore());

describe("in-memory job store (no database)", () => {
  it("deletes a finished job and its files at once, but never one still being drawn", async () => {
    await readyJob();
    expect(await deleteFinishedStencilJob(ID)).toBe("deleted");
    expect(await findStencilJob(ID)).toBeUndefined();
    expect(await listStencilOptions(ID)).toEqual([]);
    expect(getStencilObject(KEY)).toBeUndefined();
    expect(await deleteFinishedStencilJob(ID)).toBe("missing");

    await insertStencilJob({
      id: ID,
      tokenHash: hashCapabilityToken(TOKEN),
      clientId: "device",
      concept: "cat",
      style: "fine_line",
      medium: "blackwork",
      prompt: "{}",
    });
    await markJobGenerating(ID, "worker");
    expect(await deleteFinishedStencilJob(ID)).toBe("active");
    expect(await findStencilJob(ID)).toBeDefined();
  });

  it("forgets finished jobs and their files after the TTL", async () => {
    await readyJob();
    expect(sweepExpiredStencilJobs(Date.now())).toBe(0);
    expect(sweepExpiredStencilJobs(Date.now() + 61 * 60_000)).toBe(1);
    expect(await findStencilJob(ID)).toBeUndefined();
    expect(getStencilObject(KEY)).toBeUndefined();
  });

  it("lets only the token holder delete the server copy over HTTP", async () => {
    await readyJob();
    await withServer(async (origin) => {
      const wrong = await fetch(
        `${origin}/api/stencils/${ID}?token=${"b".repeat(64)}`,
        { method: "DELETE" },
      );
      expect(wrong.status).toBe(401);
      expect(await findStencilJob(ID)).toBeDefined();

      const asset = await fetch(
        `${origin}/api/stencils/${ID}/options/0-original.png?token=${TOKEN}`,
      );
      expect(asset.status).toBe(200);
      expect(await asset.text()).toBe("png");

      const ok = await fetch(`${origin}/api/stencils/${ID}?token=${TOKEN}`, {
        method: "DELETE",
      });
      expect(ok.status).toBe(204);
      expect(getStencilObject(KEY)).toBeUndefined();

      const after = await fetch(`${origin}/api/stencils/${ID}?token=${TOKEN}`);
      expect(after.status).toBe(401);
    });
  });
});
