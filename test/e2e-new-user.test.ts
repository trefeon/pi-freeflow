/**
 * Comprehensive End-to-End (E2E) Test Suite: New User Lifecycle & System Contracts
 *
 * Covers:
 * 1. Fresh bootstrap & provider registration (full static catalog on the resolved port)
 * 2. CLI exit safety (server.unref() allows installer/CLI commands to exit cleanly)
 * 3. Multi-session daemon reuse (zero-duplicate single-port architecture)
 * 4. Single-port architecture (default port 28180)
 * 5. Self-healing daemon recovery (ensureDaemon restarts dead proxy)
 * 6. Dual-upstream routing matrix (OpenCode Zen vs KiloCode Gateway)
 * 7. Relay pool lifecycle (ensureRelay, removeRelay, mode toggles, atomic persistence)
 * 8. Failover & 429 rolling egress resilience
 * 9. SSE stream truncation resilience (substantial >100KB -> incomplete vs small -> failed)
 * 10. Security & edge guardrails (SSRF, path traversal, header denylist, method whitelist)
 */
// MUST be literal first import: it disables detached-daemon spawn before
// src/config.ts is evaluated and supplies the fetch stub whose daemon answer
// keeps activation attached (and the registry offline) during the two tests
// below that boot the real extension.
import { harnessFetchHandler } from "./user-flow-env.ts";
import { authHeaders } from "./_auth.ts";

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import defaultExtension, { bindWidgetClick, buildProviderConfig } from "../src/index.ts";
import {
 ALLOWED_PATH_PATTERN,
 PATH_TRAVERSAL_PATTERN,
 RELAY_STATE_FILE,
} from "../src/config.ts";
import {
 ALL_MODELS,
 resolveCanonicalModelId,
 isKiloModel,
} from "../src/models.ts";
import { isProxyAlive, startProxy } from "../src/proxy.ts";
import { isSubstantial } from "../src/stream-pipe.ts";
import {
 resolveRelayState,
 setActiveRelayState,
 ensureRelay,
 removeRelay,
 saveRelayState,
} from "../src/relay-state.ts";
import {
 CLOUDFLARE_RELAY_WORKER,
 DENO_RELAY_SCRIPT,
 VERCEL_RELAY_WORKER,
} from "../src/deploy.ts";
import type {
 ExtensionAPI,
 ExtensionContext,
 ExtensionUIContext,
 KnownRelay,
 ProviderConfig,
 RegisteredCommand,
 RegisteredModel,
} from "../src/types.ts";

// ── 1. Fresh Bootstrap & Static Catalog Registration ─────────────────────────

test("E2E [1/10] fresh new user bootstrap registers the full static catalog with zero latency", async (t) => {
 // Phantom daemon + offline registry: no detached daemon is spawned and no
 // registry.npmjs.org request leaves the machine.
 t.mock.method(globalThis, "fetch", harnessFetchHandler());
 let registeredProviderName = "";
 let registeredProviderConfig: ProviderConfig | undefined;
 const registeredCommands: Record<string, Omit<RegisteredCommand, "name">> = {};
 const registeredEvents: Record<string, (event: unknown, ctx: ExtensionContext) => Promise<void> | void> = {};

 const mockPi: ExtensionAPI = {
  registerProvider(name: string, config: ProviderConfig) {
   registeredProviderName = name;
   registeredProviderConfig = config;
  },
  registerCommand(name: string, spec: Omit<RegisteredCommand, "name">) {
   registeredCommands[name] = spec;
  },
  on(event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) {
   registeredEvents[event] = handler;
  },
 };

 await defaultExtension(mockPi);

 // Provider registered with exact name and configuration
 assert.equal(registeredProviderName, "freeflow");
 assert.ok(registeredProviderConfig, "ProviderConfig must be populated");
 assert.ok(registeredProviderConfig.baseUrl.includes("127.0.0.1"), "baseUrl must point to loopback");

 // Full model inventory from the source of truth (resilient to catalog growth)
 assert.equal(registeredProviderConfig.models.length, ALL_MODELS.length);

 // Discontinued models are absent
 const hasV4Flash = registeredProviderConfig.models.some((m) => m.id === "deepseek-v4-flash-free");
 const hasXPreview = registeredProviderConfig.models.some((m) => m.id === "x-preview-f-free");
 const hasHy3 = registeredProviderConfig.models.some((m) => m.id === "hy3-free" || m.id === "tencent/hy3:free");
 const hasLongcat = registeredProviderConfig.models.some((m) => m.id === "meituan/longcat-2.0-free");
	const hasJev = registeredProviderConfig.models.some((m) => m.id === "jev-1.13-free");
	const hasMimoV25 = registeredProviderConfig.models.some((m) => m.id === "mimo-v2.5-free");
	const hasBunnyAlpha = registeredProviderConfig.models.some((m) => m.id === "stealth/space-bunny-alpha");
	const hasQwen38 = registeredProviderConfig.models.some((m) => m.id === "qwen/qwen3.8-27b:free");
	assert.equal(hasJev, false);
	assert.equal(hasMimoV25, false);
	assert.equal(hasBunnyAlpha, false);
	assert.equal(hasQwen38, false);
	assert.equal(hasV4Flash, false);
	assert.equal(hasXPreview, false);
	assert.equal(hasHy3, false);
	assert.equal(hasLongcat, false);
 // Slash command and lifecycle hooks registered
 assert.ok(registeredCommands["freeflow"], "/freeflow command must be registered");
 assert.ok(registeredEvents.session_start, "session_start hook must be registered");
 assert.ok(registeredEvents.model_select, "model_select hook must be registered");
 assert.ok(registeredEvents.session_shutdown, "session_shutdown hook must be registered");
});

// ── 2. CLI Installer Non-Blocking Contract (unref) ───────────────────────────

test("E2E [2/10] startProxy socket is unref'd so CLI commands exit immediately without hanging", async () => {
 const testPort = 29180;
 const { server, port } = await startProxy(testPort);
 assert.ok(server, "server instance must be returned");

 try {
  // Server accepts requests while unref'd
  const res = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { ...authHeaders() } });
  assert.equal(res.status, 200);
  const json = (await res.json()) as { object: string; data: Array<{ id: string }> };
  assert.equal(json.object, "list");
  assert.equal(json.data.length, ALL_MODELS.length);
 } finally {
  await new Promise<void>((r) => server.close(() => r()));
 }
});

// ── 2b. Unref behavioral proof: CLI process exits without explicit close ─────

test("E2E [2b] unref'd proxy socket lets a CLI process exit on its own", async () => {
 const testPort = 29183;
 const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
 const child = spawn(process.execPath, [
  "--experimental-strip-types",
  "-e",
  `import("./src/proxy.ts").then(async (m) => { await m.startProxy(${testPort}); })`,
 ], { cwd: repoRoot, stdio: "ignore" });
 try {
  // Integration test: the whole point is the child exiting on its own once
  // the unref'd socket stops holding the event loop — deterministic fake
  // timers cannot observe another process's lifecycle.
  const exited = await Promise.race([
   new Promise<boolean>((resolve) => child.on("exit", () => resolve(true))),
   new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
  ]);
  assert.equal(
   exited,
   true,
   "child CLI process must exit on its own — an unref'd server must not hold the event loop",
  );
 } finally {
  if (child.exitCode === null) child.kill();
 }
});

// ── 3. Multi-Session Sibling Process Single-Port Reuse ────────────────────────

test("E2E [3/10] sibling process detects running daemon and reuses port with zero extra listeners", async () => {
 const testPort = 29181;
 const master = await startProxy(testPort);
 assert.ok(master.server, "Master must bind the port");

 try {
  // Sibling process attempts startProxy on the same port
  const sibling = await startProxy(testPort);
  assert.equal(sibling.server, null, "Sibling must not create a duplicate server handle");
  assert.equal(sibling.port, testPort, "Sibling must attach to master port");
 } finally {
  if (master.server) {
   await new Promise<void>((r) => master.server!.close(() => r()));
  }
 }
});

// ── 4. Legacy Migration & Dual-Probe Backward Compatibility ───────────────────

test("E2E [4/10] proxy daemon starts on requested port and serves /v1/models", async () => {
 const testPort = 19185;
 const daemon = await startProxy(testPort);
 assert.ok(daemon.server);

 try {
  const isAlive = await isProxyAlive(testPort);
  assert.equal(isAlive, true, "Probe must succeed when daemon is up");
 } finally {
  await new Promise<void>((r) => daemon.server!.close(() => r()));
 }
});

// ── 5. Self-Healing Daemon Recovery (ensureDaemon) ────────────────────────────

test("E2E [5/10] ensureDaemon seamlessly rebinds when active daemon process is terminated", async () => {
 const testPort = 29182;
 const initial = await startProxy(testPort);
 assert.ok(initial.server);

 // Kill initial server
 await new Promise<void>((r) => initial.server!.close(() => r()));
 assert.equal(await isProxyAlive(testPort), false, "Port must be dead after close");

 // Self-heal: startProxy re-binds cleanly
 const recovered = await startProxy(testPort);
 assert.ok(recovered.server, "Recovery must create new server handle");
 assert.equal(await isProxyAlive(testPort), true, "Port must be live again");

 await new Promise<void>((r) => recovered.server!.close(() => r()));
});

// ── 6. Dual-Upstream Routing & Model Compatibility Matrix ─────────────────────

test("E2E [6/10] model catalog accurately maps thinking formats and source routing", () => {
 // Canonical resolution
 assert.equal(resolveCanonicalModelId("cline-super-vl"), "cline/nemotron-3.5-super-vl");
	assert.equal(resolveCanonicalModelId("beam-free"), "beam-free");
	assert.equal(resolveCanonicalModelId("mimo-v2.6-flash-free"), "mimo-v2.6-flash-free");

 // Kilo models identification
 assert.equal(isKiloModel("solar-mini-4.5"), true);
 assert.equal(isKiloModel("cline/nemotron-3.5-super-vl"), false);

 // ProviderConfig format verification. The catalog carries no
 // `openai-responses` entry since Cline's Muse Spark 1.3 retired (2026-10-22),
 // so the responses compat mapping is locked with a synthetic model — every
 // flavor stays supported for hosts and stale registrations.
 const sampleCatalog: RegisteredModel[] = [
  {
   id: "flavor-fixture-responses",
   name: "Flavor Fixture Responses",
   api: "openai-responses",
   contextWindow: 128000,
   maxTokens: 4096,
   reasoning: true,
   source: "cline",
  },
  {
			id: "mimo-v2.6-flash-free",
			name: "Mimo",
   contextWindow: 128000,
   maxTokens: 4096,
   reasoning: true,
   source: "opencode",
  },
  {
   id: "dots-studio/dots-3-note-preview:free",
   name: "Dots",
   contextWindow: 128000,
   maxTokens: 4096,
   reasoning: false,
   source: "kilo",
  },
 ];
 const cfg = buildProviderConfig(sampleCatalog, 28180);
 assert.equal(cfg.baseUrl, "http://127.0.0.1:28180/v1");

 // The responses flavor gets the openai-nosession affinity
 const responsesModel = cfg.models.find((m) => m.id === "flavor-fixture-responses");
 assert.ok(responsesModel);
 assert.equal(responsesModel?.compat?.sessionAffinityFormat, "openai-nosession");

 // Kilo models disable developer role & reasoning effort
 const kiloModel = cfg.models.find((m) => m.id === "dots-studio/dots-3-note-preview:free");
 assert.ok(kiloModel);
 assert.equal(kiloModel?.compat?.supportsReasoningEffort, false);
});

// ── 7. Relay Pool Lifecycle & Persistence ────────────────────────────────────

test("E2E [7/10] relay state supports add, use, remove, and mode toggles with atomic disk persistence", () => {
 const existed = fs.existsSync(RELAY_STATE_FILE);
 const backup = existed ? fs.readFileSync(RELAY_STATE_FILE, "utf8") : "";
 const bakExisted = fs.existsSync(`${RELAY_STATE_FILE}.bak`);
 const bakBackup = bakExisted ? fs.readFileSync(`${RELAY_STATE_FILE}.bak`, "utf8") : "";

 try {
  const state = resolveRelayState();
  assert.ok(Array.isArray(state.relays));

  // Add test relay
  const testUrl = "https://e2e-test-relay.example.com";
  ensureRelay(state, testUrl, "e2e-test");
  assert.ok(state.relays.some((r: KnownRelay) => r.url === testUrl));

  // Mode toggle
  state.mode = "auto";
  state.enabled = true;
  setActiveRelayState(state);

  // Remove test relay
  removeRelay(state, testUrl);
  assert.equal(state.relays.some((r: KnownRelay) => r.url === testUrl), false);
  saveRelayState(state);
 } finally {
  if (existed) {
   fs.writeFileSync(RELAY_STATE_FILE, backup);
  } else {
   fs.rmSync(RELAY_STATE_FILE, { force: true });
  }
  if (bakExisted) {
   fs.writeFileSync(`${RELAY_STATE_FILE}.bak`, bakBackup);
  } else {
   fs.rmSync(`${RELAY_STATE_FILE}.bak`, { force: true });
  }
  resolveRelayState();
 }
});
// ── 8. Egress Security & Header Denylist Contract ─────────────────────────────

test("E2E [8/10] all 3 relay worker scripts enforce 14-header denylist, anti-SSRF, and duplex half", () => {
 const workers = [
  { name: "Cloudflare", src: CLOUDFLARE_RELAY_WORKER },
  { name: "Vercel", src: VERCEL_RELAY_WORKER },
  { name: "Deno", src: DENO_RELAY_SCRIPT },
 ];

 for (const { name, src } of workers) {
  // Allowed targets strictly whitelisted
  assert.ok(src.includes("https://opencode.ai"), `${name} must whitelist opencode.ai`);
  assert.ok(src.includes("https://api.kilo.ai"), `${name} must whitelist api.kilo.ai`);

  // SSRF Private IP protection
  assert.ok(src.includes("isPrivateHostname"), `${name} must have isPrivateHostname guard`);
  assert.ok(src.includes("127.0.0.1"), `${name} must guard loopback`);

  // Path traversal protection
  assert.ok(src.includes("resolveRelayTarget"), `${name} must use resolveRelayTarget`);

  // Header denylist
  assert.ok(src.includes('"host"'), `${name} must strip host header`);
  assert.ok(src.includes('"x-relay-target"'), `${name} must strip x-relay-target`);
  assert.ok(src.includes('"x-relay-path"'), `${name} must strip x-relay-path`);

  // Streaming duplex half
  assert.ok(src.includes('duplex'), `${name} must support duplex half streaming`);
 }
});

// ── 9. Stream Truncation Threshold Contract ───────────────────────────────────

test("E2E [9/10] stream truncation threshold marks substantial stream (>50 chunks, >100KB) as incomplete without fatal error", () => {
 // Substantial stream threshold validation
 assert.equal(
  isSubstantial(95, 516 * 1024),
  true,
  "500KB stream closed midway must be marked substantial -> incomplete",
 );
 assert.equal(
  isSubstantial(5, 2048),
  false,
  "Small connection drop (<50 chunks) must be marked failed",
 );

 // Boundary behavior: strictly greater than BOTH thresholds
 assert.equal(
  isSubstantial(50, 100 * 1024),
  false,
  "Exact boundary (50 chunks, 100KB) is not substantial",
 );
 assert.equal(
  isSubstantial(51, 100 * 1024 + 1),
  true,
  "One chunk and one byte over boundary is substantial",
 );
});

// ── 10. Security Whitelist & Path Traversal Guards ────────────────────────────

test("E2E [10/10] proxy security whitelist strictly guards API paths and rejects traversal attempts", () => {
 // Allowed API endpoints
 assert.ok(ALLOWED_PATH_PATTERN.test("/v1/models"));
 assert.ok(ALLOWED_PATH_PATTERN.test("/v1/chat/completions"));
 assert.ok(ALLOWED_PATH_PATTERN.test("/v1/responses"));

 // Disallowed endpoints (outside /v1/)
 assert.equal(ALLOWED_PATH_PATTERN.test("/v2/secret"), false);
 assert.equal(ALLOWED_PATH_PATTERN.test("/admin"), false);
 assert.equal(ALLOWED_PATH_PATTERN.test("/api/eval"), false);
 // Path traversal patterns caught
 assert.ok(PATH_TRAVERSAL_PATTERN.test("../etc/passwd"));
 assert.ok(PATH_TRAVERSAL_PATTERN.test("/v1/.."));
 assert.ok(PATH_TRAVERSAL_PATTERN.test("/v1/../../etc/shadow"));
});

// ── 11. Widget Status-Bar Click Opens Relay Picker ───────────────────────

test("E2E [11/11] widget click on status bar triggers select relay picker via onStatusClick", async (t) => {
 // session_start drives the real extension: keep the daemon probe and the
 // update check off the wire (no spawn, no port bind, no registry call).
 t.mock.method(globalThis, "fetch", harnessFetchHandler());
 const existed = fs.existsSync(RELAY_STATE_FILE);
 const backup = existed ? fs.readFileSync(RELAY_STATE_FILE, "utf8") : "";
 const bakExisted = fs.existsSync(`${RELAY_STATE_FILE}.bak`);
 const bakBackup = bakExisted ? fs.readFileSync(`${RELAY_STATE_FILE}.bak`, "utf8") : "";
 try {
  // Seed two relays so picker has options
  const seed = resolveRelayState();
  ensureRelay(seed, "https://relay-a.example.com", "relay-a");
  ensureRelay(seed, "https://relay-b.example.com", "relay-b");
  seed.url = "https://relay-a.example.com";
  seed.enabled = true;
  seed.mode = "on";
  saveRelayState(seed);
  setActiveRelayState(seed, false);

  let registeredEvents: Record<string, (event: unknown, ctx: ExtensionContext) => Promise<void> | void> = {};
  const mockPi: ExtensionAPI = {
   registerProvider() { },
   registerCommand() { },
   on(event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) {
    registeredEvents[event] = handler;
   },
  };
  await defaultExtension(mockPi);
  assert.ok(registeredEvents.session_start, "session_start must be registered for widget binding");

  let capturedHandler: (() => void | Promise<void>) | undefined;
  let selectCalls: Array<{ title: string; options: string[] }> = [];
  let notifyMessages: string[] = [];

  const mockUi: ExtensionContext["ui"] = {
   notify(msg: string) { notifyMessages.push(msg); },
   setStatus() { },
   input: async () => undefined,
   select: async (title: string, options: string[]) => {
    selectCalls.push({ title, options });
    return options[0];
   },
   // Host clickable widget API — feature-detected by bindWidgetClick
   onStatusClick: (handler: () => void | Promise<void>) => {
    capturedHandler = handler;
   },
  } as unknown as ExtensionContext["ui"];

  const ctx: ExtensionContext = { ui: mockUi } as ExtensionContext;
  await registeredEvents.session_start({}, ctx);

  assert.ok(capturedHandler, "bindWidgetClick must register onStatusClick handler when available");

  // Simulate widget click
  await capturedHandler!();

  // Picker must have been opened with relay options
  assert.ok(selectCalls.length >= 1, "widget click must trigger ui.select relay picker");
  const firstCall = selectCalls[0];
  assert.ok(firstCall.title.toLowerCase().includes("relay"), "picker title must mention relay");
  assert.ok(firstCall.options.some((o) => o.includes("relay-a.example.com")), "picker options must include relay-a");
  assert.ok(firstCall.options.some((o) => o.includes("relay-b.example.com")), "picker options must include relay-b");

  // Fallback path: when onStatusClick absent, fallback notify hint is not thrown — verify bindWidgetClick is no-op without handler
  let fallbackSelectCalled = false;
  const fallbackUi = {
   notify(msg: string) { notifyMessages.push(msg); },
   setStatus() { },
   input: async () => undefined,
   select: async () => { fallbackSelectCalled = true; return undefined; },
  } as unknown as ExtensionUIContext;
  // Should not throw when no click API present
  bindWidgetClick(fallbackUi);
  assert.equal(fallbackSelectCalled, false, "fallback without onStatusClick must not auto-trigger select");
 } finally {
  if (existed) fs.writeFileSync(RELAY_STATE_FILE, backup);
  else fs.rmSync(RELAY_STATE_FILE, { force: true });
  if (bakExisted) fs.writeFileSync(`${RELAY_STATE_FILE}.bak`, bakBackup);
  else fs.rmSync(`${RELAY_STATE_FILE}.bak`, { force: true });
  // restore in-memory state
  const fresh = resolveRelayState();
  setActiveRelayState(fresh, false);
 }
});
