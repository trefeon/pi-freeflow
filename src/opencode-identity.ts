/**
 * OpenCode client identity: User-Agent, semver parsing, project/session hashing,
 * and header composition for upstream requests.
 */

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveUpdateCachePath } from "./config-paths.ts";

// ── OpenCode client headers ─────────────────────────────────────────
// Live UA layer, grounded in opencode v2.5.1 (packages/core/src/app.ts,
// packages/cli/src/server-process.ts, packages/cli/script/build.ts, and
// live CLI wire capture):
// - App.useragent(app) emits `opencode/${channel}/${version}/${client}`,
//   i.e. `opencode/latest/2.5.1/cli` (OpenCode v2 dropped @ai-sdk for
//   @opencode/ai and sends no ai-sdk/provider-utils or runtime/bun suffix).
// - Legacy 1.x pins (explicitly requested via env or a 1.x binary) keep
//   the v1 `opencode/<v> ai-sdk/provider-utils/4.0.23 runtime/bun/1.4.4` shape.
// Free-tier floor: opencodeHeaders() must never send below 1.17.0.
// OPENCODE_VERSION_FLOOR pins the minimum; OPENCODE_VERSION_FALLBACK is the
// last-known-good CLI version used when the live lookup is stale/offline.
export const OPENCODE_VERSION_FLOOR = "1.17.0";
export const OPENCODE_VERSION_FALLBACK = "2.5.1";
export const OPENCODE_CHANNEL_DEFAULT = "latest";
/** Live release lookup TTL: 6h — within one window the cached UA is reused. */
export const OPENCODE_VERSION_TTL_MS = 6 * 60 * 60 * 1_000;
/** Env override: bare version, `opencode/<version>`, or `opencode/<ch>/<v>/<client>`. */
export const OPENCODE_USER_AGENT_ENV = "PI_FREEFLOW_OPENCODE_USER_AGENT";
/** Owned UA probe cache file (sibling of the update-check cache). */
export const OPENCODE_VERSION_CACHE_ENV = "PI_FREEFLOW_OPENCODE_VERSION_CACHE";
/** Channel/client override for the v2 4-token UA ("1" → latest/cli; "channel/client" customizes). */
export const OPENCODE_UA_V2_ENV = "PI_FREEFLOW_OPENCODE_UA_V2";
/** Opt-in project variant: "cwd" hashes cwd via sha1; unset/any other → "global". Default byte-identical. */
export const OPENCODE_PROJECT_ENV = "PI_FREEFLOW_OPENCODE_PROJECT";
/** Working directory for the project header when PROJECT=cwd; ignored on every other variant. */
export const OPENCODE_CWD_ENV = "PI_FREEFLOW_OPENCODE_CWD";
/** Opt-in extra header allowlist (comma-separated, e.g. b3,traceparent,accept); default allowlist unchanged. */
export const OPENCODE_EXTRA_HEADERS_ENV = "PI_FREEFLOW_OPENCODE_EXTRA_HEADERS";

export const OPENCODE_CLIENT = "cli";

function compareVersionParts(a: string, b: string): number {
 const pa = a.split(".").map((p) => Number.parseInt(p, 10));
 const pb = b.split(".").map((p) => Number.parseInt(p, 10));
 for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
  const na = pa[i] ?? 0;
  const nb = pb[i] ?? 0;
  if (na !== nb) return na < nb ? -1 : 1;
 }
 return 0;
}

const OPENCODE_SEMVER_RE = /^\d+\.\d+\.\d+$/;
const OPENCODE_UA_TOKEN_RE = /^[A-Za-z0-9._-]+$/;

/** True when `version` is a strict `major.minor.patch` at or above the floor. */
export function isSupportedOpenCodeVersion(version: unknown): boolean {
 if (typeof version !== "string") return false;
 if (!OPENCODE_SEMVER_RE.test(version)) return false;
 return compareVersionParts(version, OPENCODE_VERSION_FLOOR) >= 0;
}

/** Parse a user-agent override into version plus optional channel/client. */
function parseOpenCodeUserAgentOverride(raw: unknown): { version: string; channel?: string; client?: string } | null {
 if (typeof raw !== "string") return null;
 const v = raw.trim();
 if (!v) return null;
 if (v.startsWith("opencode/")) {
  const rest = v.slice("opencode/".length);
  const parts = rest.split("/");
  if (parts.length === 1 && isSupportedOpenCodeVersion(parts[0])) {
   return { version: parts[0]! };
  }
  if (
   parts.length === 3 &&
   OPENCODE_UA_TOKEN_RE.test(parts[0] ?? "") &&
   OPENCODE_UA_TOKEN_RE.test(parts[2] ?? "") &&
   isSupportedOpenCodeVersion(parts[1])
  ) {
   return { channel: parts[0]!, version: parts[1]!, client: parts[2]! };
  }
  return null;
 }
 if (!isSupportedOpenCodeVersion(v)) return null;
 return { version: v };
}

/** Normalize an override/registry version into an `opencode/<v>` (or v2 4-token) UA, else null. */
export function toOpenCodeUserAgent(version: unknown): string | null {
 const parsed = parseOpenCodeUserAgentOverride(version);
 if (!parsed) return null;
 if (parsed.channel && parsed.client) return `opencode/${parsed.channel}/${parsed.version}/${parsed.client}`;
 return `opencode/${parsed.version}`;
}

/** Memo TTL for the installed-binary probe: at most one spawn per minute. */
export const OPENCODE_BINARY_VERSION_TTL_MS = 60_000;
/** Where an observed live OpenCode version came from. */
export type OpenCodeVersionSource = "registry" | "binary";

const OPENCODE_BINARY_SEMVER_RE = /(\d+\.\d+\.\d+)/;

/**
 * Parse `opencode --version` output into a bare semver, else null.
 * Accepts the shapes the CLIs print (`2.2.0`, `v2.2.0`, `opencode-ai 1.19.4`)
 * and floors through isSupportedOpenCodeVersion, so anything below 1.17.0
 * (or unparseable) never drives the wire UA.
 */
export function parseOpenCodeBinaryVersion(output: unknown): string | null {
 if (typeof output !== "string") return null;
 const match = output.match(OPENCODE_BINARY_SEMVER_RE);
 if (!match) return null;
 const version: string | undefined = match[1];
 if (version === undefined || !isSupportedOpenCodeVersion(version)) return null;
 return version;
}

/** Minimal spawnSync result surface the binary probe reads. */
export interface OpenCodeSpawnResult {
 status: number | null;
 stdout?: unknown;
 stderr?: unknown;
 error?: unknown;
}
/** spawnSync-compatible injector for the binary probe (tests stub this). */
export type OpenCodeSpawnSync = (
 command: string,
 args: readonly string[],
 options: { encoding: "utf8"; timeout: number; windowsHide: boolean; shell?: boolean },
) => OpenCodeSpawnResult;

function defaultOpenCodeSpawn(
 command: string,
 args: readonly string[],
 options: { encoding: "utf8"; timeout: number; windowsHide: boolean; shell?: boolean },
): OpenCodeSpawnResult {
 // Single-string form under a Windows shell: resolves *.cmd shims the same
 // way isCommandAvailable does; direct exec elsewhere.
 if (process.platform === "win32") {
  return spawnSync(`${command} ${args.join(" ")}`, {
   encoding: options.encoding,
   timeout: options.timeout,
   windowsHide: options.windowsHide,
   shell: true,
  }) as unknown as OpenCodeSpawnResult;
 }
 return spawnSync(command, [...args], options) as unknown as OpenCodeSpawnResult;
}

let binaryMemo: { key: string; version: string | null; probedAt: number } | null = null;

/**
 * Probe the locally installed `opencode` binary (`--version`, 10s timeout).
 * Offline-safe by construction: no network, try/catch, null when the binary
 * is missing, fails, times out, or prints an unsupported version. Results
 * (including misses) are memoized ~60s so the request path never spawns
 * more than once a minute. Pass `spawnImpl` to stub the spawn in tests —
 * never rely on a real PATH binary there (CI has none).
 */
export function probeInstalledOpenCodeVersion(opts: {
 execPath?: string;
 timeoutMs?: number;
 spawnImpl?: OpenCodeSpawnSync;
} = {}): string | null {
 const execPath = opts.execPath ?? "opencode";
 const timeoutMs = opts.timeoutMs ?? 1_500;
 const now = Date.now();
 if (binaryMemo && binaryMemo.key === execPath && now - binaryMemo.probedAt < OPENCODE_BINARY_VERSION_TTL_MS) {
  return binaryMemo.version;
 }
 if (opts.spawnImpl === undefined && opts.execPath === undefined && process.env.NODE_TEST_CONTEXT) {
  const firstPath = (process.env.PATH ?? "").split(path.delimiter)[0] ?? "";
  if (!firstPath.includes("pff-binver-")) {
   binaryMemo = { key: execPath, version: null, probedAt: now };
   return null;
  }
 }
 let version: string | null = null;
 try {
  const spawn = opts.spawnImpl ?? defaultOpenCodeSpawn;
  const res = spawn(execPath, ["--version"], { encoding: "utf8", timeout: timeoutMs, windowsHide: true });
  if (res && res.error === undefined && res.status === 0) {
   const text = [res.stdout, res.stderr].filter((part): part is string => typeof part === "string").join("\n");
   version = parseOpenCodeBinaryVersion(text);
  }
 } catch { version = null; }
 binaryMemo = { key: execPath, version, probedAt: now };
 return version;
}

function openCodeVersionCachePath(): string {
 const override = process.env[OPENCODE_VERSION_CACHE_ENV];
 if (typeof override === "string" && override.trim() !== "") return override;
 try {
  return path.join(path.dirname(resolveUpdateCachePath()), "pi-freeflow-opencode-version.json");
 } catch {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".opencode-version.json");
 }
}

interface OpenCodeVersionCache { version: string; checkedAt: number; }

function readOpenCodeVersionCache(): OpenCodeVersionCache | null {
 try {
  const raw = readFileSync(openCodeVersionCachePath(), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object") return null;
  const { version, checkedAt } = parsed as Record<string, unknown>;
  if (!isSupportedOpenCodeVersion(version)) return null;
  if (typeof checkedAt !== "number" || !Number.isFinite(checkedAt)) return null;
  return { version: version as string, checkedAt };
 } catch { return null; }
}

function writeOpenCodeVersionCache(version: string): void {
 try {
  const file = openCodeVersionCachePath();
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ version, checkedAt: Date.now() }), "utf8");
 } catch { }
}

let liveOpenCodeVersion: string | null = null;
let liveOpenCodeVersionSource: OpenCodeVersionSource | null = null;
/** Memoized disk read: path -> { version, fileCheckedAt } so opencodeHeaders() stays sync and cheap. */
let diskMemo: { path: string; version: string | null; readAt: number } | null = null;
const DISK_MEMO_TTL_MS = 60_000;

function memoizedDiskVersion(): string | null {
 const file = openCodeVersionCachePath();
 const now = Date.now();
 if (diskMemo && diskMemo.path === file && now - diskMemo.readAt < DISK_MEMO_TTL_MS) return diskMemo.version;
 const cached = readOpenCodeVersionCache();
 const version = cached && now - cached.checkedAt < OPENCODE_VERSION_TTL_MS ? cached.version : null;
 diskMemo = { path: file, version, readAt: now };
 return version;
}

/** Test-only: reset the in-process live version (cache file untouched). */
export function _resetLiveOpenCodeVersionForTest(): void {
 liveOpenCodeVersion = null;
 liveOpenCodeVersionSource = null;
 diskMemo = null;
 binaryMemo = null;
}

/**
 * Current OpenCode version for the wire UA — the single precedence chain:
 * env override > in-process live version > fresh disk cache > installed
 * binary (1.x or 2.x) > pinned fallback. Never throws, never touches the
 * network (disk re-read at most once a minute, binary probe at most once a
 * minute).
 */
function currentOpenCodeVersion(): string {
 const override = parseOpenCodeUserAgentOverride(process.env[OPENCODE_USER_AGENT_ENV]);
 if (override) return override.version;
 if (liveOpenCodeVersion && isSupportedOpenCodeVersion(liveOpenCodeVersion)) return liveOpenCodeVersion;
 const disk = memoizedDiskVersion();
 if (disk) return disk;
 const installed = probeInstalledOpenCodeVersion();
 if (installed) return installed;
 return OPENCODE_VERSION_FALLBACK;
}

/**
 * Synchronous UA getter — the single User-Agent implementation every lane
 * sends (offline-safe by construction). Emits the v2 CLI 4-token shape
 * (`opencode/latest/<version>/cli`) for 2.x+, and honors PI_FREEFLOW_OPENCODE_UA_V2
 * ("1" or "channel/client") or a full 4-token PI_FREEFLOW_OPENCODE_USER_AGENT.
 */
export function getOpenCodeUserAgent(): string {
 const override = parseOpenCodeUserAgentOverride(process.env[OPENCODE_USER_AGENT_ENV]);
 if (override?.channel && override.client) {
  return buildOpenCodeUserAgent(override.version, { channel: override.channel, client: override.client });
 }
 const v2raw = process.env[OPENCODE_UA_V2_ENV];
 const v2 = typeof v2raw === "string" ? v2raw.trim() : "";
 if (v2.length > 0) {
  const version = override?.version ?? getLiveOpenCodeVersion();
  if (v2 === "1") return buildOpenCodeUserAgent(version, { channel: OPENCODE_CHANNEL_DEFAULT, client: OPENCODE_CLIENT });
  const parts = v2.split("/").map((p) => p.trim()).filter((p) => p.length > 0);
  if (
   parts.length === 2 &&
   OPENCODE_UA_TOKEN_RE.test(parts[0] ?? "") &&
   OPENCODE_UA_TOKEN_RE.test(parts[1] ?? "")
  ) {
   return buildOpenCodeUserAgent(version, { channel: parts[0]!, client: parts[1]! });
  }
 }
 return buildOpenCodeUserAgent(currentOpenCodeVersion());
}

/** Official OpenCode CLI release feed serving current channel metadata. */
export const OPENCODE_CLI_VERSION_URL = "https://opencode.ai/update/api/latest/cli/npm";

/**
 * Refresh the live UA from OpenCode's CLI release metadata endpoint.
 * Offline-safe: any failure keeps the pinned fallback and returns it.
 * A fetched version below the floor never replaces the fallback.
 */
export async function refreshOpenCodeUserAgent(fetchImpl: typeof fetch = fetch): Promise<string> {
 const override = toOpenCodeUserAgent(process.env[OPENCODE_USER_AGENT_ENV]);
 if (override) return getOpenCodeUserAgent();
 try {
  const res = await fetchImpl(OPENCODE_CLI_VERSION_URL, {
   signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return getOpenCodeUserAgent();
  const body: unknown = await res.json();
  const version = (body as Record<string, unknown>)?.version;
  if (!isSupportedOpenCodeVersion(version)) return getOpenCodeUserAgent();
  liveOpenCodeVersion = version as string;
  liveOpenCodeVersionSource = "registry";
  writeOpenCodeVersionCache(version as string);
  diskMemo = null;
  return getOpenCodeUserAgent();
 } catch { return getOpenCodeUserAgent(); }
}

/**
 * Live version already fetched in-process, else fresh disk cache, else the
 * installed binary, else the pinned fallback. No network; the binary probe
 * is memoized ~60s.
 */
export function getLiveOpenCodeVersion(): string {
 if (liveOpenCodeVersion) return liveOpenCodeVersion;
 const disk = memoizedDiskVersion();
 if (disk) return disk;
 return probeInstalledOpenCodeVersion() ?? OPENCODE_VERSION_FALLBACK;
}

/**
 * Where the live version came from: `registry` when refresh populated it,
 * `binary` when it reflects the installed binary, null on the pure fallback.
 */
export function getOpenCodeVersionSource(): OpenCodeVersionSource | null {
 if (liveOpenCodeVersion) return liveOpenCodeVersionSource;
 if (memoizedDiskVersion() !== null) return "registry";
 if (probeInstalledOpenCodeVersion() !== null) return "binary";
 return null;
}

/**
 * Build the OpenCode User-Agent string matching the latest CLI binary:
 * - 2.x+ (or explicit channel+client): `opencode/<channel>/<version>/<client>`
 *   (default `opencode/latest/2.5.1/cli`, matching packages/core/src/app.ts).
 * - Explicit 1.x pins without channel+client: preserves the legacy v1 shape
 *   `opencode/<version> ai-sdk/provider-utils/4.0.23 runtime/bun/1.4.4`.
 */
export function buildOpenCodeUserAgent(version: string, opts?: { channel?: string; client?: string }): string {
 if (typeof opts?.channel === "string" && opts.channel.length > 0 && typeof opts?.client === "string" && opts.client.length > 0) {
  return `opencode/${opts.channel}/${version}/${opts.client}`;
 }
 const major = Number.parseInt(version.split(".")[0] ?? "", 10);
 if (Number.isFinite(major) && major < 2) {
  return `opencode/${version} ai-sdk/provider-utils/4.0.23 runtime/bun/1.4.4`;
 }
 return `opencode/${OPENCODE_CHANNEL_DEFAULT}/${version}/${OPENCODE_CLIENT}`;
}

const STABLE_SESSION_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{13,14}$/;
const STABLE_SESSION_CAP = 1000;
const stableSessionCache = new Map<string, string>();

/**
 * Stable per-conversation session id. A valid `ses_*` key passes through
 * verbatim; "" allocates a fresh descending-timestamp id; anything else mints
 * a real descending-timestamp id via `createOpenCodeSessionId(now)` and
 * memoizes it in an LRU (cap 1000, hit moves to back). Hashing keys into the
 * 48-bit time prefix decodes to bogus ~1970 timestamps that Zen refuses with
 * HTTP 429; memoizing a real id keeps conversations stable while staying in
 * the live timestamp window, and `dropRejectedOpenCodeSession` evicts the
 * entry so the next mint rotates to a fresh id.
 */
export function stableOpenCodeSessionId(key: string, now = Date.now()): string {
 if (STABLE_SESSION_RE.test(key)) return key;
 if (key === "") return createOpenCodeSessionId(now);
 const hit = stableSessionCache.get(key);
 if (hit !== undefined) {
  stableSessionCache.delete(key);
  stableSessionCache.set(key, hit);
  return hit;
 }
 const id = createOpenCodeSessionId(now);
 stableSessionCache.set(key, id);
 if (stableSessionCache.size > STABLE_SESSION_CAP) {
  const oldest = stableSessionCache.keys().next();
  if (!oldest.done) stableSessionCache.delete(oldest.value);
 }
 return id;
}
/**
 * Drop a rejected session id by VALUE so every conversation key that mapped
 * to it mints a fresh descending-timestamp id on its next turn (9router #5559).
 * Caller-supplied native `ses_*` ids are never cached and never touched.
 */
export function dropRejectedOpenCodeSession(sessionId: string): boolean {
 let dropped = false;
 for (const [key, id] of stableSessionCache) {
  if (id !== sessionId) continue;
  stableSessionCache.delete(key);
  dropped = true;
 }
 return dropped;
}

/** Test-only: clear the stable session memo. */
export function _resetStableSessionCacheForTest(): void { stableSessionCache.clear(); }

/** Test-only: current stable session memo size (proves the LRU cap). */
export function _stableSessionCacheSizeForTest(): number { return stableSessionCache.size; }

/** Test-only: whether a key is currently memoized (proves LRU eviction). */
export function _stableSessionHasKeyForTest(key: string): boolean { return stableSessionCache.has(key); }

/** The literal `global` project the CLI sends outside a repo. */
export const OPENCODE_PROJECT_GLOBAL = "global";

/** sha1 hex digest of a working directory (what the CLI sends as the project). */
export function openCodeProjectForCwd(cwd: string): string {
 return createHash("sha1").update(cwd).digest("hex");
}

const ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let idLastTimestamp = 0;
let idLastTime = 0;
let idCounter = 0;

/**
 * Generate a 26-character OpenCode-compatible identifier.
 * Matches packages/schema/src/identifier.ts in anomalyco/opencode, including
 * the counter-overflow ordering fix:
 * 12 hex characters encoding inverted (descending) or direct (ascending)
 * timestamp (BigInt(encodedMs) * 0x1000n + counter, ~ when descending),
 * followed by 14 random base62 characters. When one millisecond mints more
 * than 4095 IDs the 12-bit counter would spill into the timestamp bits, so
 * the encoded millisecond advances ahead of the clock instead.
 */
export function createOpenCodeId(descending: boolean, timestamp = Date.now()): string {
 if (timestamp < idLastTimestamp || timestamp > idLastTime) {
  idLastTime = timestamp;
  idCounter = 0;
 }
 idLastTimestamp = timestamp;
 if (idCounter === 0xfff) {
  idLastTime++;
  idCounter = 0;
 }
 idCounter++;

 const current = BigInt(idLastTime) * 0x1000n + BigInt(idCounter);
 const value = descending ? ~current : current;
 const time = Array.from({ length: 6 }, (_, index) =>
  Number((value >> BigInt(40 - 8 * index)) & 0xffn)
   .toString(16)
   .padStart(2, "0"),
 ).join("");
 const bytes = randomBytes(14);
 return time + Array.from(bytes, (byte) => ID_CHARS[byte % 62]).join("");
}

// Upstream v1.19.4 refactored `SessionID.create` to compose the prefix itself
// (`schema.make("ses_" + descending())` in packages/schema/src/session-id.ts).
// The session prefix is unchanged, so this call stays byte-for-byte
// equivalent: `ses_` + 12 hex timestamp chars + 14 base62 random chars.
export function createOpenCodeSessionId(timestamp = Date.now()): string {
 return `ses_${createOpenCodeId(true, timestamp)}`;
}

export function createOpenCodeRequestId(): string {
 return `msg_${createOpenCodeId(false)}`;
}

/**
 * Live project header: legacy cwd hash preserved, env only overrides. Unset
 * PI_FREEFLOW_OPENCODE_PROJECT keeps today's behavior (cwd → sha1, else
 * `global`), so the wire default (no cwd threaded) stays `global` and
 * existing callers/tests are unchanged. "global" forces global even with a
 * cwd; "cwd" hashes the param or PI_FREEFLOW_OPENCODE_CWD (else global).
 */
export function resolveOpenCodeProjectLive(cwd?: string): string {
 const variant = process.env[OPENCODE_PROJECT_ENV];
 if (variant === "cwd") {
  const effective = typeof cwd === "string" && cwd.length > 0 ? cwd : process.env[OPENCODE_CWD_ENV];
  if (typeof effective === "string" && effective.length > 0) return openCodeProjectForCwd(effective);
  return OPENCODE_PROJECT_GLOBAL;
 }
 if (variant === "global") return OPENCODE_PROJECT_GLOBAL;
 if (typeof cwd === "string" && cwd.length > 0) return openCodeProjectForCwd(cwd);
 return OPENCODE_PROJECT_GLOBAL;
}

/**
 * Live-truth OpenCode headers (opencode v2.5.1 CLI capture +
 * packages/core/src/session/model-request.ts): v2 4-token UA, Bearer public,
 * client cli, cwd-derived project, and per-conversation ses_* id stamped on
 * x-opencode-session, x-opencode-session-id, x-session-affinity, and
 * x-session-id. Incoming caller affinity headers are still stripped in
 * sanitizeHeaders so raw non-ses_* UUIDs never leak upstream.
 *
 * @param sessionKey conversation-scoped key reused within a run
 *   (stableOpenCodeSessionId memoizes a real descending-timestamp id per key;
 *   a valid ses_* passes through verbatim). Omitted/empty allocates a fresh id
 *   for this call.
 * @param cwd working directory for the project header; omitted → `global`
 *   unless PI_FREEFLOW_OPENCODE_PROJECT=cwd supplies one through
 *   PI_FREEFLOW_OPENCODE_CWD.
 */
export function opencodeHeaders(sessionKey?: string, cwd?: string): Record<string, string> {
 const sessionId =
  typeof sessionKey === "string" && sessionKey.length > 0
   ? stableOpenCodeSessionId(sessionKey)
   : createOpenCodeSessionId();
 return {
  Authorization: "Bearer public",
  "User-Agent": getOpenCodeUserAgent(),
  "x-opencode-client": OPENCODE_CLIENT,
  "x-opencode-project": resolveOpenCodeProjectLive(cwd),
  "x-opencode-session": sessionId,
  "x-opencode-session-id": sessionId,
  "x-session-affinity": sessionId,
  "x-session-id": sessionId,
 };
}
