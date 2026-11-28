/**
 * Runtime auto-retirement for free-model catalog entries.
 *
 * The bundled catalog in models.ts is a reviewed baseline; upstream keeps
 * retiring and reviving free models between package releases. This module
 * makes the live catalog self-maintaining: a model that answers a model-level
 * death verdict (410 deprecated, 401 not supported, 404 model not found, 400
 * "Model is unavailable") is retired in a persistent registry and dropped from
 * the active catalog, so the picker and /v1/models stop serving it without a
 * code change or a release.
 *
 * Retirement is evidence-bound and reversible:
 *  - availability faults (402/408/429/5xx, timeouts, "Endpoint is
 *    unavailable") never retire anything;
 *  - an id that appears again in a live Zen or Kilo listing is revived
 *    automatically (listing presence is positive evidence of revival);
 *  - a manual revival is a single entry deletion in the JSON file.
 */

import fs from "node:fs";
import path from "node:path";
import { RETIRED_MODELS_FILE } from "./config-paths.ts";
import { writeFileAtomic } from "./atomic-write.ts";
import { logWarn } from "./logger.ts";
import type { Upstream } from "./types.ts";

export interface RetiredModelEntry {
 /** Canonical catalog id. */
 id: string;
 /** Upstream lane the id was served from, when known. */
 source?: Upstream;
 /** HTTP status of the death verdict. */
 status: number;
 /** Upstream's own message, trimmed to a bounded length. */
 reason: string;
 /** Epoch ms when the verdict was recorded. */
 retiredAt: number;
}

export interface ModelDeathVerdict {
 /** True only for a model-level rejection, never an availability fault. */
 dead: boolean;
 /** Bounded upstream message, when the body carried one. */
 reason?: string;
}

/** Bounds keep the registry file small even under a pathological upstream. */
const MAX_REASON_LENGTH = 200;
const MAX_ENTRIES = 500;

/**
 * Bodies that describe availability, not the model itself. A 404 carrying
 * this marker is the shared gateway "Endpoint is unavailable" answer and is
 * retried by every probe, never treated as a retirement.
 */
const ENDPOINT_UNAVAILABLE_PATTERN = /endpoint is unavailable/i;
/**
 * The body must name the model and carry a retirement verdict within a short
 * distance. This deliberately does not match capability complaints such as
 * "feature 'reasoning_effort for this model' is not currently supported" or
 * "model does not support tools": those describe the request shape, not a
 * retired model.
 */
const MODEL_VERDICT_PATTERN = new RegExp(
 String.raw`model\b[\s\S]{0,120}?(has been deprecated|is unavailable|not supported|does not exist|model[_ ]not[_ ]found|no such model)`,
 "i",
);

function boundedReason(bodyText: unknown): string {
 if (typeof bodyText !== "string") return "";
 const text = bodyText.replace(/\s+/g, " ").trim();
 return text.length > MAX_REASON_LENGTH ? `${text.slice(0, MAX_REASON_LENGTH)}…` : text;
}

/**
 * Classify one upstream failure as a model-level death verdict.
 *
 * Conservative by design: only statuses that name the model itself retire an
 * entry. 402/403/408/429/5xx and transport failures are availability faults.
 * A 403 free-tier gate is a session/network verdict, not a model verdict.
 */
export function classifyModelDeath(status: number, bodyText: unknown): ModelDeathVerdict {
 if (!Number.isFinite(status)) return { dead: false };
 const reason = boundedReason(bodyText);
 if (status === 410) return { dead: true, reason: reason || "HTTP 410 deprecated" };
 if (status === 404) {
  if (ENDPOINT_UNAVAILABLE_PATTERN.test(reason)) return { dead: false, reason };
  return { dead: true, reason: reason || "HTTP 404 model not found" };
 }
 if (status === 401 || status === 400) {
  return MODEL_VERDICT_PATTERN.test(reason)
   ? { dead: true, reason }
   : { dead: false, reason };
 }
 return { dead: false, reason };
}

interface RetiredModelsFile {
 version: 1;
 models: Record<string, RetiredModelEntry>;
}

let cache: Map<string, RetiredModelEntry> | null = null;

function isEntry(value: unknown): value is RetiredModelEntry {
 if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
 const rec = value as Record<string, unknown>;
 return typeof rec.id === "string" && rec.id.length > 0 &&
  typeof rec.status === "number" && Number.isFinite(rec.status) &&
  typeof rec.reason === "string" &&
  typeof rec.retiredAt === "number" && Number.isFinite(rec.retiredAt);
}

function load(): Map<string, RetiredModelEntry> {
 if (cache !== null) return cache;
 const entries = new Map<string, RetiredModelEntry>();
 try {
  const raw: unknown = JSON.parse(fs.readFileSync(RETIRED_MODELS_FILE, "utf8"));
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
   const models = (raw as Record<string, unknown>).models;
   if (models !== null && typeof models === "object" && !Array.isArray(models)) {
    for (const [id, entry] of Object.entries(models as Record<string, unknown>)) {
     if (isEntry(entry) && entry.id === id) entries.set(id, entry);
    }
   }
  }
 } catch {
  // Missing or unreadable registry is an empty registry: never fatal.
 }
 cache = entries;
 return entries;
}

function persist(entries: Map<string, RetiredModelEntry>): void {
 try {
  const dir = path.dirname(RETIRED_MODELS_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const models: Record<string, RetiredModelEntry> = {};
  for (const [id, entry] of entries) models[id] = entry;
  const data: RetiredModelsFile = { version: 1, models };
  writeFileAtomic(RETIRED_MODELS_FILE, JSON.stringify(data, null, 2));
 } catch (err) {
  logWarn("Could not persist the retired-model registry", { error: String(err) });
 }
}

/** True when the id was auto-retired at runtime. Static dead-listing lives in catalog.ts. */
export function isRetiredModelId(id: string): boolean {
 const clean = typeof id === "string" ? id.trim() : "";
 return clean.length > 0 && load().has(clean);
}

/** Every runtime-retired id, sorted for deterministic output. */
export function getRetiredModelIds(): string[] {
 return [...load().keys()].sort();
}

/** Copy of the runtime-retired entries, sorted by id. */
export function getRetiredModels(): RetiredModelEntry[] {
 return [...load().values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Record a death verdict. Returns true when the entry was newly retired; an
 * already-retired id keeps its first verdict (no reason churn in the file).
 */
export function retireModel(entry: Omit<RetiredModelEntry, "retiredAt"> & { retiredAt?: number }): boolean {
 const id = typeof entry.id === "string" ? entry.id.trim() : "";
 if (!id) return false;
 const entries = load();
 if (entries.has(id)) return false;
 if (entries.size >= MAX_ENTRIES) {
  const oldest = [...entries.values()].sort((a, b) => a.retiredAt - b.retiredAt)[0];
  if (oldest) entries.delete(oldest.id);
 }
 entries.set(id, {
  id,
  source: entry.source,
  status: entry.status,
  reason: entry.reason,
  retiredAt: entry.retiredAt ?? Date.now(),
 });
 persist(entries);
 return true;
}

/** Revive an id (live listing re-appeared, or manual recovery). */
export function reviveModel(id: string): boolean {
 const clean = typeof id === "string" ? id.trim() : "";
 if (!clean) return false;
 const entries = load();
 if (!entries.delete(clean)) return false;
 persist(entries);
 return true;
}

/** Test-only: forget the in-memory registry so the file is re-read. */
export function _resetRetiredModelsForTest(): void {
 cache = null;
}
