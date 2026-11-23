import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";
import { getApiBaseUrl } from "../constants/api";
import { INSTANT_DRAW_MESSAGE } from "../shared/instant-draw";
import type { StyleId, MediumId } from "./studio-theme";
import {
  DEFAULT_CATALOG_FILTERS,
  type CatalogFilters,
  type CatalogColorMix,
} from "../shared/catalog-filters";
import {
  LOCAL_FILE_PREFIX,
  clearDesigns,
  deleteDesigns,
  fileKey,
  getDesign,
  getFile,
  listDesigns,
  putDesign,
  putFinishedDesign,
  requestPersistentStorage,
  type FileKind,
} from "./design-store";

export type ArtworkSource = "ai";
export type StencilOption = {
  id: string;
  index: number;
  pngUrl: string;
  originalUrl: string;
  colorUrl?: string;
  colorMode?: CatalogColorMix;
  colorTreatment?: "filled" | "ink_only" | "monochrome";
  colorStatus?: "ready" | "failed";
  colorWarning?: string;
  svgUrl?: string;
  width: number;
  height: number;
  mirrored: true;
  title?: string;
  source?: ArtworkSource;
};
export type StencilJob = {
  id: string;
  status: "queued" | "generating" | "processing" | "ready" | "failed";
  stage: string;
  progress: number;
  concept: string;
  style: StyleId;
  medium: MediumId;
  prompt?: string;
  source?: ArtworkSource;
  filters?: CatalogFilters;
  error?: string;
  options: StencilOption[];
  createdAt: string;
};
export type SavedJob = {
  id: string;
  token: string;
  concept: string;
  style: StyleId;
  medium: MediumId;
  createdAt: string;
  filters?: CatalogFilters;
};
export type PendingRequest = {
  concept: string;
  style: StyleId;
  medium: MediumId;
  clientId: string;
  requestId: string;
  capabilityToken: string;
  createdAt: string;
  filters?: CatalogFilters;
};
/** Old history list from when jobs lived in a server database; those jobs no longer exist. */
const LEGACY_LIBRARY_KEY = "ohmyink:stencil-library:v1";
const MAX_SAVED_DESIGNS = 40;
const CLIENT_KEY = "ohmyink:device-id:v1";
const PENDING_KEY = "ohmyink:pending-request:v1";

export function absoluteAsset(url: string): string {
  if (/^(https?:|blob:|data:)/.test(url)) return url;
  return `${getApiBaseUrl()}${url.startsWith("/") ? url : `/${url}`}`;
}
export function randomId(): string {
  return Crypto.randomUUID();
}
export class StudioRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
  }
}
async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init.headers },
  });
  const json = await response.json().catch(() => ({
    error: "The studio is temporarily unavailable. Please try again.",
  }));
  if (!response.ok) {
    const messages: Record<string, string> = {
      invalid_request: "Please enter a valid tattoo idea and try again.",
      instant_draw_only: INSTANT_DRAW_MESSAGE,
      generation_limit_reached:
        "Two designs are already in progress on this device. Open My designs and wait for them to finish.",
      service_unavailable:
        "The studio is temporarily unavailable. Please reconnect and try again.",
      unauthorized: "This device no longer has access to that design.",
      idempotency_token_required:
        "This request was already accepted, but its saved access credential does not match.",
      asset_unavailable:
        "The stencil file is temporarily unavailable. Please try again.",
      family_design_only:
        "This idea can’t be created here. Please try a different one.",
      origin_not_allowed:
        "This page can’t reach the studio from here. Please open the studio from its main address.",
      not_found: "That design could not be found. Please start a new search.",
      color_version_unavailable:
        "The color version isn’t ready yet. Showing the original design instead.",
      pending_request_unresolved:
        "An earlier request still needs confirmation. Please reconnect first.",
    };
    throw new StudioRequestError(
      messages[json.error] ||
        "Unable to complete this request. Please try again.",
      json.error || "unknown_error",
      response.status,
    );
  }
  return json as T;
}
export async function loadPendingRequest(): Promise<PendingRequest | null> {
  try {
    return JSON.parse((await AsyncStorage.getItem(PENDING_KEY)) || "null");
  } catch {
    return null;
  }
}
export async function createStencil(
  concept: string,
  style: StyleId,
  medium: MediumId,
  requestId: string,
  filters: CatalogFilters = DEFAULT_CATALOG_FILTERS,
): Promise<SavedJob> {
  let clientId = await AsyncStorage.getItem(CLIENT_KEY);
  if (!clientId) {
    clientId = randomId();
    await AsyncStorage.setItem(CLIENT_KEY, clientId);
  }
  let pending = await loadPendingRequest();
  if (pending && pending.requestId !== requestId) {
    throw new StudioRequestError(
      "An earlier request still needs confirmation. Reconnect to recover it before starting another search.",
      "pending_request_unresolved",
      409,
    );
  }
  if (!pending) {
    const bytes = await Crypto.getRandomBytesAsync(32);
    const capabilityToken = Array.from(bytes, (value) =>
      value.toString(16).padStart(2, "0"),
    ).join("");
    pending = {
      concept,
      style,
      medium,
      clientId,
      requestId,
      capabilityToken,
      createdAt: new Date().toISOString(),
      filters: { ...filters },
    };
    // Persist before the first network call. Retries can prove ownership without reissuing secrets.
    await AsyncStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  }
  let created: { id: string; token: string };
  try {
    created = await request<{ id: string; token: string }>("/api/stencils", {
      method: "POST",
      body: JSON.stringify(pending),
    });
  } catch (failure) {
    // Definitive server rejections never created a job, so nothing is left to recover.
    if (
      failure instanceof StudioRequestError &&
      [400, 409, 429].includes(failure.status)
    )
      await AsyncStorage.removeItem(PENDING_KEY);
    throw failure;
  }
  const saved: SavedJob = {
    id: created.id,
    token: pending.capabilityToken,
    concept: pending.concept,
    style: pending.style,
    medium: pending.medium,
    createdAt: pending.createdAt,
    filters: pending.filters || { ...DEFAULT_CATALOG_FILTERS },
  };
  requestPersistentStorage();
  await putDesign({ id: saved.id, saved, savedAt: Date.now() });
  const overflow = (await listDesigns<SavedJob>()).slice(MAX_SAVED_DESIGNS);
  await deleteDesigns(overflow.map((record) => record.id));
  overflow.forEach((record) => forgetObjectUrls(record.id));
  await AsyncStorage.removeItem(PENDING_KEY);
  return saved;
}
const FILE_FIELDS: readonly [keyof StencilOption, FileKind][] = [
  ["originalUrl", "original"],
  ["pngUrl", "stencil"],
  ["colorUrl", "color"],
  ["svgUrl", "svg"],
];

/** Saving files needs IndexedDB and Blob URLs; the native app keeps using the server's URLs. */
function canKeepFilesLocally(): boolean {
  try {
    return (
      typeof indexedDB !== "undefined" &&
      indexedDB !== null &&
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    );
  } catch {
    return false;
  }
}

/** One Blob URL per saved file for this page session, released when the design is deleted. */
const objectUrls = new Map<string, string>();
function forgetObjectUrls(jobId: string): void {
  for (const [key, url] of objectUrls) {
    if (!key.startsWith(`${jobId}/`)) continue;
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Already released.
    }
    objectUrls.delete(key);
  }
}

/** Turns the stored `local:<key>` file references into Blob URLs the page can show. */
async function withLocalUrls(job: StencilJob): Promise<StencilJob> {
  const options = await Promise.all(
    job.options.map(async (option) => {
      const next: StencilOption = { ...option };
      for (const [field] of FILE_FIELDS) {
        const value = option[field];
        if (typeof value !== "string" || !value.startsWith(LOCAL_FILE_PREFIX))
          continue;
        const key = value.slice(LOCAL_FILE_PREFIX.length);
        let url = objectUrls.get(key);
        if (!url) {
          const blob = await getFile(key);
          if (!blob) throw new Error("local_file_missing");
          url = URL.createObjectURL(blob);
          objectUrls.set(key, url);
        }
        (next as Record<string, unknown>)[field] = url;
      }
      return next;
    }),
  );
  return { ...job, options };
}

/** Downloads every file of a finished job and stores the job and files on this device. */
async function keepFinishedJob(
  saved: SavedJob,
  job: StencilJob,
): Promise<StencilJob> {
  const files = new Map<string, Blob>();
  const stored: StencilJob = {
    ...job,
    options: await Promise.all(
      job.options.map(async (option) => {
        const next: StencilOption = { ...option };
        for (const [field, kind] of FILE_FIELDS) {
          const url = option[field];
          if (typeof url !== "string" || !url) continue;
          const response = await fetch(absoluteAsset(url));
          if (!response.ok) throw new Error("file_download_failed");
          const key = fileKey(job.id, option.index, kind);
          files.set(key, await response.blob());
          (next as Record<string, unknown>)[field] =
            `${LOCAL_FILE_PREFIX}${key}`;
        }
        return next;
      }),
    ),
  };
  const existing = await getDesign<SavedJob>(saved.id);
  await putFinishedDesign(
    {
      id: saved.id,
      saved,
      savedAt: existing?.savedAt ?? Date.now(),
      job: stored,
    },
    files,
  );
  const local = await withLocalUrls(stored);
  forgetServerCopy(saved);
  return local;
}

/**
 * Everything is now on this device, so the server copy is deleted at once instead of waiting for
 * its expiry. Best effort: if this call fails, the server still drops it after its TTL.
 */
function forgetServerCopy(saved: SavedJob): void {
  void fetch(
    `${getApiBaseUrl()}/api/stencils/${encodeURIComponent(saved.id)}?token=${encodeURIComponent(saved.token)}`,
    { method: "DELETE" },
  ).catch(() => undefined);
}

/**
 * Local first: a design saved on this device opens from IndexedDB with no network at all. Otherwise
 * the server is asked; once the job is ready its files are copied here, because the server forgets
 * them after a while.
 */
export async function getStencil(saved: SavedJob): Promise<StencilJob> {
  if (canKeepFilesLocally()) {
    const record = await getDesign<SavedJob>(saved.id).catch(() => undefined);
    if (record?.job) {
      try {
        return await withLocalUrls(record.job);
      } catch {
        // A file went missing; fall through and try the server once more.
      }
    }
  }
  const job = await request<StencilJob>(
    `/api/stencils/${encodeURIComponent(saved.id)}?token=${encodeURIComponent(saved.token)}`,
  );
  if (job.status !== "ready" || !canKeepFilesLocally()) return job;
  try {
    return await keepFinishedJob(saved, job);
  } catch {
    // Show the server copy now; the next open tries to save it again.
    return job;
  }
}
export async function loadLibrary(): Promise<SavedJob[]> {
  try {
    await AsyncStorage.removeItem(LEGACY_LIBRARY_KEY);
  } catch {
    // Nothing to clean up.
  }
  try {
    return (await listDesigns<SavedJob>()).map((record) => record.saved);
  } catch {
    return [];
  }
}
/** Removes one design (and its files) from this device and returns what is left (order kept). */
export async function removeSavedJob(id: string): Promise<SavedJob[]> {
  return removeSavedJobs([id]);
}
/** Removes several designs (and their files) from this device and returns what is left. */
export async function removeSavedJobs(
  ids: readonly string[],
): Promise<SavedJob[]> {
  await deleteDesigns(ids);
  ids.forEach(forgetObjectUrls);
  return loadLibrary();
}
export async function checkStudio(): Promise<boolean> {
  try {
    const result = await request<{ ok: boolean }>("/api/health");
    return result.ok;
  } catch {
    return false;
  }
}
export async function removeLocalHistory(): Promise<void> {
  await clearDesigns();
  for (const key of [...objectUrls.keys()]) forgetObjectUrls(key.split("/")[0]);
  await AsyncStorage.multiRemove([LEGACY_LIBRARY_KEY, PENDING_KEY]);
}
