import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These suites cover the optional color-version feature, which is off by default.
process.env.AI_COLOR_VERSIONS = "on";

const mocks = vi.hoisted(() => ({
  findRequest: vi.fn(),
  findJob: vi.fn(),
  insert: vi.fn(),
  options: vi.fn(),
  put: vi.fn(),
  save: vi.fn(),
  failed: vi.fn(),
  generate: vi.fn(),
  getUrl: vi.fn(),
  split: vi.fn(),
  unique: vi.fn(),
  single: vi.fn(),
}));

vi.mock("../server/stencils/repository", () => ({
  countClientActiveJobs: vi.fn().mockResolvedValue(0),
  failOrphanedInProcessStencilJobs: vi.fn().mockResolvedValue(0),
  findStencilJob: mocks.findJob,
  findStencilJobByRequest: mocks.findRequest,
  insertStencilJob: mocks.insert,
  listQueuedStencilJobs: vi.fn().mockResolvedValue([]),
  listStencilOptions: mocks.options,
  markJobFailed: mocks.failed,
  markJobGenerating: vi.fn().mockResolvedValue(undefined),
  markJobProcessing: vi.fn().mockResolvedValue(undefined),
  saveReadyStencilOptions: mocks.save,
}));
vi.mock("../server/stencils/platform", () => ({
  generateImage: mocks.generate,
  getStencilObject: mocks.getUrl,
  isStencilPlatformConfigured: vi.fn(() => true),
  putStencilObject: mocks.put,
}));
vi.mock("../server/stencils/imageProcessor", () => ({
  createMirroredStencilPng: vi.fn().mockResolvedValue({
    png: Buffer.from("mirrored"),
    width: 64,
    height: 64,
  }),
  splitContactSheet: mocks.split,
  uniqueQuadrants: mocks.unique,
  singleDesign: mocks.single,
  potraceIsAvailable: vi.fn().mockResolvedValue(false),
  stencilProcessingConfig: vi.fn(() => ({
    threshold: 180,
    minimumComponentPixels: 3,
  })),
  traceStencilSvg: vi.fn().mockResolvedValue(undefined),
}));

import {
  createAiJobPrompt,
  parseAiJobPrompt,
} from "../server/stencils/jobMetadata";
import { aiFallbackOptionTitle } from "../server/stencils/aiFallback";
import { persistActualColorTreatments } from "../server/stencils/colorOutcomes";
import { parseStencilInput } from "../server/stencils/prompt";
import { registerStencilRoutes } from "../server/stencils/routes";
import {
  createStencilJob,
  hashCapabilityToken,
  runStencilJob,
} from "../server/stencils/service";

const token = "a".repeat(64);
const id = "11111111-1111-4111-8111-111111111111";
const baseInput = {
  concept: "fine line flower",
  style: "fine_line" as const,
  medium: "blackwork" as const,
  clientId: "fallback-test-client",
  capabilityToken: token,
};

function aiPrompt(
  colorMode: "any" | "monochrome" | "red_accent" = "any",
  variations?: number,
): string {
  return createAiJobPrompt({
    version: 1,
    mode: "ai",
    concept: "nebula",
    style: "fine_line",
    medium: "blackwork",
    filters: {
      category: "all",
      artStyle: "fine_line",
      colorMix: colorMode,
      ...(variations === undefined ? {} : { variations }),
    },
    colorMode,
    fillEnclosedRegions: true,
  });
}

function legacyAiPrompt(
  colorMode: "any" | "monochrome" | "red_accent" = "any",
): string {
  return createAiJobPrompt({
    version: 1,
    mode: "ai",
    concept: "nebula",
    style: "cyber",
    medium: "blackwork",
    filters: {
      category: "all",
      artStyle: "cyber_ornamental",
      colorMix: colorMode,
    },
    colorMode,
    fillEnclosedRegions: true,
  });
}

function job(prompt: string, status: "queued" | "ready" = "queued") {
  return {
    id,
    tokenHash: hashCapabilityToken(token),
    clientId: baseInput.clientId,
    concept: "nebula",
    style: "fine_line",
    medium: "blackwork",
    prompt,
    status,
    stage: status === "ready" ? "Ready for preview" : "Queued",
    progress: status === "ready" ? 100 : 0,
    error: null,
    createdAt: new Date("2026-10-26T00:00:00.000Z"),
  };
}

async function withServer(
  callback: (origin: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  registerStencilRoutes(app);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    server.close();
    await once(server, "close");
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findRequest.mockResolvedValue(undefined);
  mocks.findJob.mockResolvedValue(undefined);
  mocks.insert.mockResolvedValue(undefined);
  mocks.options.mockResolvedValue([
    {
      id: "option-1",
      optionIndex: 0,
      originalStorageKey: `stencils/${id}/0-original.png`,
      stencilStorageKey: `stencils/${id}/0-stencil.png`,
      svgStorageKey: null,
      width: 64,
      height: 64,
    },
  ]);
  mocks.put.mockResolvedValue(undefined);
  mocks.save.mockResolvedValue(undefined);
  mocks.failed.mockResolvedValue(undefined);
  mocks.getUrl.mockReturnValue({
    bytes: Buffer.from("stored-file"),
    contentType: "image/png",
  });
  mocks.generate.mockResolvedValue({
    bytes: Buffer.from("contact-sheet"),
    mimeType: "image/png",
  });
  mocks.unique.mockImplementation(async (quadrants) => quadrants);
  mocks.single.mockResolvedValue([
    { index: 0, bytes: Buffer.from("single-design"), width: 32, height: 32 },
  ]);
  mocks.split.mockResolvedValue(
    [0, 1, 2, 3].map((index) => ({
      index,
      bytes: Buffer.from(`original-${index}`),
      width: 32,
      height: 32,
    })),
  );
});

afterEach(async () => {
  // createStencilJob intentionally enqueues asynchronously; let metadata-only tests drain while
  // their findJob mock still resolves undefined so they cannot observe a later test's job fixture.
  await new Promise<void>((resolve) => setImmediate(resolve));
  vi.clearAllMocks();
});

describe("AI-only source decisions", () => {
  it("sends every request to AI, even ideas the old catalog used to match", async () => {
    await createStencilJob({ ...baseInput, requestId: "former-catalog-hit" });

    const stored = parseAiJobPrompt(mocks.insert.mock.calls[0][0].prompt);
    expect(stored).toMatchObject({
      version: 1,
      mode: "ai",
      concept: "fine line flower",
    });
    // Generation happens later in the queue, never while the request is accepted.
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("ignores a legacy catalogId from an old client and still queues AI work", async () => {
    const parsed = parseStencilInput({
      ...baseInput,
      requestId: "legacy-catalog-id",
      catalogId: "fine-line-tulip",
    });
    expect(parsed).not.toHaveProperty("catalogId");

    await createStencilJob(parsed);
    expect(JSON.parse(mocks.insert.mock.calls[0][0].prompt)).toMatchObject({
      mode: "ai",
    });
  });

  it("leaves the variation number out of the title when only one design remains", () => {
    expect(aiFallbackOptionTitle("happy cat", 0, 1)).toBe(
      "AI-created happy cat",
    );
    expect(aiFallbackOptionTitle("happy cat", 1, 4)).toBe(
      "AI-created happy cat - variation 2",
    );
    expect(aiFallbackOptionTitle("happy cat", 0)).toBe(
      "AI-created happy cat - variation 1",
    );
  });

  it("keeps Surprise me and mandalas allowed and blocks blank/explicit input before provider work", async () => {
    expect(
      parseStencilInput({ ...baseInput, concept: "Surprise me" }).concept,
    ).toBe("Surprise me");
    expect(
      parseStencilInput({ ...baseInput, concept: "small mandala flower" })
        .concept,
    ).toBe("small mandala flower");
    expect(() => parseStencilInput({ ...baseInput, concept: "" })).toThrow(
      "invalid_request",
    );
    expect(() =>
      parseStencilInput({ ...baseInput, concept: "nude pin-up" }),
    ).toThrow("instant_draw_only");
    expect(mocks.generate).not.toHaveBeenCalled();
  });
});

describe("persisted AI fallback", () => {
  it("persists stable AI source metadata before queueing a zero-match free-text request", async () => {
    await createStencilJob({
      ...baseInput,
      concept: "nebula",
      requestId: "zero-match-fallback",
      filters: {
        category: "all",
        artStyle: "fine_line",
        colorMix: "any",
      },
    });

    const stored = parseAiJobPrompt(mocks.insert.mock.calls[0][0].prompt);
    expect(stored).toEqual({
      version: 1,
      mode: "ai",
      concept: "nebula",
      style: "fine_line",
      medium: "blackwork",
      filters: {
        category: "all",
        artStyle: "fine_line",
        colorMix: "any",
      },
      colorMode: "any",
      fillEnclosedRegions: true,
    });
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  const savedIndexes = () =>
    (mocks.save.mock.calls[0][1] as { optionIndex: number }[]).map(
      (option) => option.optionIndex,
    );
  const originalUploads = () =>
    mocks.put.mock.calls.filter(([key]) =>
      String(key).endsWith("-original.png"),
    ).length;

  it("asks again for the missing designs when duplicates are dropped, then renumbers", async () => {
    // First sheet: only 2 distinct designs. The top-up sheet brings the other 2.
    mocks.unique
      .mockImplementationOnce(async (quadrants) => quadrants.slice(0, 2))
      .mockImplementationOnce(async (quadrants) => quadrants.slice(0, 4));
    mocks.findJob.mockResolvedValue(job(aiPrompt()));

    await runStencilJob(id);

    expect(mocks.failed).not.toHaveBeenCalled();
    expect(mocks.generate).toHaveBeenCalledTimes(2);
    expect(originalUploads()).toBe(4);
    expect(savedIndexes()).toEqual([0, 1, 2, 3]);
  });

  it("stops after the extra rounds and keeps what it has when duplicates never go away", async () => {
    mocks.unique.mockImplementation(async (quadrants) => quadrants.slice(0, 2));
    mocks.findJob.mockResolvedValue(job(aiPrompt()));

    await runStencilJob(id);

    // One call plus two top-ups, never more.
    expect(mocks.generate).toHaveBeenCalledTimes(3);
    expect(mocks.failed).not.toHaveBeenCalled();
    expect(savedIndexes()).toEqual([0, 1]);
    expect(originalUploads()).toBe(2);
  });

  it("keeps the designs it already has when a top-up call fails", async () => {
    mocks.unique.mockImplementation(async (quadrants) => quadrants.slice(0, 2));
    mocks.generate
      .mockResolvedValueOnce({
        bytes: Buffer.from("sheet"),
        mimeType: "image/png",
      })
      .mockRejectedValueOnce(new Error("provider down"));
    mocks.findJob.mockResolvedValue(job(aiPrompt()));

    await runStencilJob(id);

    expect(mocks.failed).not.toHaveBeenCalled();
    expect(savedIndexes()).toEqual([0, 1]);
  });

  it("makes exactly the requested number of designs from one sheet", async () => {
    mocks.findJob.mockResolvedValue(job(aiPrompt("any", 2)));

    await runStencilJob(id);

    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(mocks.generate.mock.calls[0][0]).toContain(
      "Create 4 distinct tattoo design variations",
    );
    expect(savedIndexes()).toEqual([0, 1]);
    expect(originalUploads()).toBe(2);
  });

  it("makes one design from one full-frame image, with no sheet to split", async () => {
    mocks.findJob.mockResolvedValue(job(aiPrompt("any", 1)));

    await runStencilJob(id);

    expect(mocks.generate).toHaveBeenCalledOnce();
    const prompt = mocks.generate.mock.calls[0][0] as string;
    expect(prompt).toContain("Create 1 tattoo design of nebula.");
    expect(prompt).toContain("Exactly 1 artwork");
    expect(prompt).not.toContain("2x2");
    expect(mocks.split).not.toHaveBeenCalled();
    expect(mocks.single).toHaveBeenCalledOnce();
    expect(savedIndexes()).toEqual([0]);
  });

  it("generates one 2x2 contact sheet, stores four separate originals, and prepares four AI options", async () => {
    mocks.findJob.mockResolvedValue(job(aiPrompt()));

    await runStencilJob(id);

    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(mocks.generate.mock.calls[0][0]).toContain(
      "Create 4 distinct tattoo design variations of nebula.",
    );
    expect(mocks.generate.mock.calls[0][0]).toContain(
      "extremely fine hairline tattoo",
    );
    expect(mocks.generate.mock.calls[0][0]).toContain(
      "--no sexual or explicit content",
    );
    expect(mocks.split).toHaveBeenCalledWith(Buffer.from("contact-sheet"));
    expect(mocks.failed).not.toHaveBeenCalled();
    expect(
      mocks.put.mock.calls.filter(([key]) =>
        String(key).endsWith("-original.png"),
      ),
    ).toHaveLength(4);
    expect(mocks.save).toHaveBeenCalledWith(
      id,
      expect.arrayContaining([
        expect.objectContaining({ optionIndex: 0 }),
        expect.objectContaining({ optionIndex: 1 }),
        expect.objectContaining({ optionIndex: 2 }),
        expect.objectContaining({ optionIndex: 3 }),
      ]),
    );
    expect(mocks.failed).not.toHaveBeenCalled();
  });

  it("reuses a proved idempotency credential before source selection or provider work", async () => {
    mocks.findRequest.mockResolvedValue({
      id: "existing-ai-job",
      tokenHash: hashCapabilityToken(token),
    });

    await expect(
      createStencilJob({
        ...baseInput,
        concept: "nebula",
        requestId: "same-ai-request",
      }),
    ).resolves.toEqual({ id: "existing-ai-job", token, reused: false });
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("fails an old catalog job safely without calling the provider", async () => {
    mocks.findJob.mockResolvedValue(
      job(
        JSON.stringify({
          version: 3,
          mode: "catalog",
          catalogIds: ["fine-line-tulip"],
        }),
      ),
    );

    await runStencilJob(id);

    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.failed).toHaveBeenCalledWith(
      id,
      "Your AI tattoo ideas could not be prepared. Please create a new request to retry.",
    );
  });

  it("fails malformed versioned source metadata without provider fallthrough", async () => {
    mocks.findJob.mockResolvedValue(
      job(JSON.stringify({ version: 999, mode: "ai", concept: "nebula" })),
    );

    await runStencilJob(id);

    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.failed).toHaveBeenCalledOnce();
  });
});

describe("public source and color compatibility", () => {
  it("exposes AI source and a neutral concept-based title", async () => {
    mocks.findJob.mockResolvedValue(
      job(
        persistActualColorTreatments(legacyAiPrompt("red_accent"), [
          "filled",
          "filled",
          "filled",
          "filled",
        ]),
        "ready",
      ),
    );

    await withServer(async (origin) => {
      const response = await fetch(
        `${origin}/api/stencils/${id}?token=${token}`,
      );
      expect(response.status).toBe(200);
      const payload = await response.json();
      expect(payload).toMatchObject({ source: "ai" });
      expect(payload.options[0]).toMatchObject({
        source: "ai",
        title: "AI-created nebula",
        colorMode: "red_accent",
        colorTreatment: "filled",
      });
      expect(payload.options[0]).not.toHaveProperty("catalogId");
      expect(payload.options[0]).not.toHaveProperty("collection");
      expect(payload.options[0]).not.toHaveProperty("page");
    });
  });

  it("requires the capability token for color assets", async () => {
    mocks.findJob.mockResolvedValue(
      job(
        persistActualColorTreatments(aiPrompt("red_accent"), [
          "filled",
          "filled",
          "filled",
          "filled",
        ]),
        "ready",
      ),
    );

    await withServer(async (origin) => {
      const forbidden = await fetch(
        `${origin}/api/stencils/${id}/options/0-color.png?token=${"b".repeat(64)}`,
        { redirect: "manual" },
      );
      expect(forbidden.status).toBe(401);
    });
  });

  it("persists and serves actual mixed open-line and enclosed AI color outcomes rather than inferring filled from intent", async () => {
    const makeSource = async (closed: boolean) => {
      const pixels = Buffer.alloc(12 * 12 * 3, 255);
      for (let y = 2; y <= 9; y++)
        for (let x = 2; x <= 9; x++) {
          if (x === 2 || y === 2 || y === 9 || (closed && x === 9))
            pixels.fill(0, (y * 12 + x) * 3, (y * 12 + x) * 3 + 3);
        }
      return sharp(pixels, { raw: { width: 12, height: 12, channels: 3 } })
        .png()
        .toBuffer();
    };
    const open = await makeSource(false),
      closed = await makeSource(true);
    const proposal = await sharp({
      create: {
        width: 12,
        height: 12,
        channels: 3,
        background: { r: 220, g: 40, b: 50 },
      },
    })
      .png()
      .toBuffer();
    mocks.generate.mockResolvedValue({
      bytes: proposal,
      mimeType: "image/png",
    });
    mocks.split.mockResolvedValue(
      [open, closed, open, closed].map((bytes, index) => ({
        index,
        bytes,
        width: 12,
        height: 12,
      })),
    );
    mocks.findJob.mockResolvedValue(job(aiPrompt("red_accent")));
    await runStencilJob(id);
    expect(mocks.failed).not.toHaveBeenCalled();
    expect(mocks.generate).toHaveBeenCalledTimes(5);
    const [readyJobId, options, actualPrompt] = mocks.save.mock.calls[0];
    expect(readyJobId).toBe(id);
    expect(JSON.parse(actualPrompt).optionColorTreatments).toEqual([
      "ink_only",
      "filled",
      "ink_only",
      "filled",
    ]);
    mocks.options.mockResolvedValue(options);
    mocks.findJob.mockResolvedValue(job(actualPrompt, "ready"));
    await withServer(async (origin) => {
      const response = await fetch(
        `${origin}/api/stencils/${id}?token=${token}`,
      );
      const payload = await response.json();
      expect(
        payload.options.map(
          (option: { colorTreatment: string }) => option.colorTreatment,
        ),
      ).toEqual(["ink_only", "filled", "ink_only", "filled"]);
      expect(
        payload.options.every(
          (option: { source: string }) => option.source === "ai",
        ),
      ).toBe(true);
    });
  });
  it("serves only the AI original, with no color calls or color URLs, when color versions are off", async () => {
    process.env.AI_COLOR_VERSIONS = "off";
    try {
      mocks.findJob.mockResolvedValue(job(aiPrompt("red_accent")));
      await runStencilJob(id);
      expect(mocks.failed).not.toHaveBeenCalled();
      // Only the single 2x2 contact-sheet generation; no per-option color edits.
      expect(mocks.generate).toHaveBeenCalledOnce();
      expect(
        mocks.put.mock.calls.filter(([key]) => String(key).includes("color")),
      ).toHaveLength(0);

      mocks.findJob.mockResolvedValue(job(aiPrompt("red_accent"), "ready"));
      await withServer(async (origin) => {
        const response = await fetch(
          `${origin}/api/stencils/${id}?token=${token}`,
        );
        const payload = await response.json();
        expect(payload.options[0]).toHaveProperty("originalUrl");
        expect(payload.options[0]).not.toHaveProperty("colorUrl");
        const colorAsset = await fetch(
          `${origin}/api/stencils/${id}/options/0-color.png?token=${token}`,
          { redirect: "manual" },
        );
        expect(colorAsset.status).toBe(404);
      });
    } finally {
      process.env.AI_COLOR_VERSIONS = "on";
    }
  });

  it("does not guess a filled label for a ready color asset without actual outcome metadata", async () => {
    mocks.findJob.mockResolvedValue(job(aiPrompt("red_accent"), "ready"));
    await withServer(async (origin) => {
      const response = await fetch(
        `${origin}/api/stencils/${id}?token=${token}`,
      );
      const payload = await response.json();
      expect(payload.options[0]).toHaveProperty("colorUrl");
      expect(payload.options[0]).not.toHaveProperty("colorTreatment");
    });
  });
});
