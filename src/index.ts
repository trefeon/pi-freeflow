/**
 * pi-freeflow — Modular, high-resiliency LLM extension for Pi & Oh My Pi (OMP)
 *
 * Provides access to the free-model catalog (OpenCode Zen, KiloCode Gateway, Cline, OVH) with:
 * - Single-port daemon reuse on 28180 across concurrent subagents
 * - Multi-cloud rolling egress relays (Vercel Edge, Cloudflare, Deno)
 * - 0ms instant startup with verified static catalog and background live health checks
 * - Per-model thinking/reasoning translation and streaming SSE pass-through
 */
import fs from "node:fs";
import path from "node:path";
import {
 getAliveCatalog,
 readCatalogCache,
 refreshCatalog,
 setAliveCatalog,
} from "./catalog.ts";
import { ensureDaemon as ensureClientDaemon, ensureProxyReady, getClientPort, releaseClient, retainClient } from "./client.ts";
import { createCommandSpec, stopLogsFollow, updateStatusBar } from "./commands.ts";
import { HOST, ONBOARDED_FLAG_FILE, PORT } from "./config.ts";
import { logInfo, logWarn } from "./logger.ts";
import { ALL_MODELS, MODEL_MAP, getModelUpstream, resolveCanonicalModelId } from "./models.ts";
import { isRetiredModelId } from "./retired-models.ts";
import { ensureToken } from "./token.ts";
import { checkForUpdateInBackground } from "./update-checker.ts";
import {
 ensureRelay,
 getActiveRelayState,
 resolveRelayState,
 setActiveRelayState,
 setStatusUi,
 setFreeFlowModelActive,
 shortRelayLabel,
} from "./relay-state.ts";
import type {
 ExtensionAPI,
 ExtensionContext,
 ExtensionUIContext,
 ProviderConfig,
 RegisteredModel,
} from "./types.ts";

// Re-export all sub-modules for clean library and programmatic usage
export * from "./types.ts";
export * from "./config.ts";
export * from "./logger.ts";
export * from "./models.ts";
export * from "./catalog.ts";
export * from "./relay-state.ts";
export * from "./relay.ts";
export * from "./deploy.ts";
export * from "./stream-pipe.ts";
export * from "./proxy.ts";
export * from "./tool-translation.ts";
export * from "./commands.ts";
/**
 * Bind widget click to relay picker when host supports it.
 * Feature-detects `onStatusClick` (or similar) on ExtensionUIContext.
 * Falls back to no-op; status hint already tells user to use `/freeflow use`.
 */
export function bindWidgetClick(ui: ExtensionUIContext): void {
 const anyUi = ui as unknown as Record<string, unknown>;
 const candidates = ["onStatusClick", "onStatusBarClick", "onWidgetClick"] as const;
 let clickFn: ((h: () => void | Promise<void>) => unknown) | undefined;
 for (const name of candidates) {
  const v = anyUi[name];
  if (typeof v === "function") {
   clickFn = v as (h: () => void | Promise<void>) => unknown;
   break;
  }
 }
 if (!clickFn) return;
 try {
  clickFn.call(anyUi, async () => {
   try {
    const state = getActiveRelayState();
    if (!state.relays.length) {
     ui.notify("Use /freeflow use — no relays saved. Add one with /freeflow add <URL>", "info");
     return;
    }
    const fmt = (r: { url: string; label?: string }, idx: number) => {
     const isAct = r.url === state.url ? "★ " : "  ";
     const lbl = r.label ? `[${r.label}] ` : `[${shortRelayLabel(r.url, state.relays)}] `;
     return `${isAct}[${idx + 1}] ${lbl}→ ${r.url}`;
    };
    const opts = state.relays.map(fmt);
    const choice = await ui.select("Switch active relay", opts);
    if (!choice) return;
    const idx = opts.indexOf(choice);
    const match = idx >= 0 ? state.relays[idx] : undefined;
    // Fallback find by formatting match
    const resolved = match ?? state.relays.find((r, i) => fmt(r, i) === choice);
    if (!resolved) return;
    state.enabled = true;
    state.url = resolved.url;
    ensureRelay(state, resolved.url, resolved.label);
    setActiveRelayState(state);
    setStatusUi(ui);
    updateStatusBar(ui);
    ui.notify(`Relay active: ${resolved.label || shortRelayLabel(resolved.url, state.relays)}`, "info");
   } catch { }
  });
 } catch { }
}


/**
 * Construct standard ProviderConfig for pi-ai / OMP registration.
 *
 * `apiKey` carries the local installation token (src/token.ts) so the host
 * sends `Authorization: Bearer <token>` on every /v1 request; the proxy
 * validates it and strips it before going upstream. Read-or-create: the host
 * may build its provider config before the daemon has written the file.
 */
export function buildProviderConfig(
 models: RegisteredModel[],
 port: number = PORT,
): ProviderConfig {
 return {
  baseUrl: `http://${HOST}:${port}/v1`,
  apiKey: ensureToken(),
  api: "openai-completions",
  compat: { supportsDeveloperRole: false },
  models: models.map((m) => {
   const efforts = m.thinkingLevelMap
    ? (Object.keys(m.thinkingLevelMap) as (keyof typeof m.thinkingLevelMap)[]).filter(
     (k) => m.thinkingLevelMap![k] !== null && k !== "off",
    )
    : ["minimal", "low", "medium", "high", "xhigh"];

   return {
    id: m.id,
    name: m.name,
    api: m.api,
    owned_by: m.source === "kilo" ? "kilocode" : m.source === "cline" ? "clinecode" : m.source === "ovh" ? "ovhcloud" : "opencode",
    reasoning: m.reasoning,
    thinking: m.reasoning
     ? {
      mode: "effort",
      efforts: efforts.length > 0 ? efforts : ["low", "high", "max"],
     }
     : undefined,
    thinkingLevelMap: m.thinkingLevelMap,
    input: m.input ?? ["text"],
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
     ...(m.thinkingFormat
     ? {
      supportsDeveloperRole: false,
      thinkingFormat: m.thinkingFormat,
     }
     : m.api === "openai-responses"
      ? { sessionAffinityFormat: "openai-nosession" }
      : m.source === "kilo" || m.source === "cline"
       ? {
        supportsDeveloperRole: false,
        supportsReasoningEffort: !!m.thinkingLevelMap,
       }
       // OVH is a plain OpenAI chat endpoint. Without an explicit format the
       // host sees the loopback proxy URL, classifies the lane as a local
       // backend and treats `Qwen3.x` ids as template-dialect Qwen, emitting
       // `chat_template_kwargs` that OVH rejects with
       // `400 feature 'extra arguments: ...' is not currently supported`.
       // Pin the format so the host sends `reasoning_effort` instead.
       : m.source === "ovh"
        ? {
         supportsDeveloperRole: false,
         supportsReasoningEffort: !!m.thinkingLevelMap,
         thinkingFormat: "openai",
         // The host derives these two from the loopback base URL before the
         // spec override lands: `thinkingFormat` is overridden above, but
         // `qwenPreserveThinking` was already latched on and still emits
         // `chat_template_kwargs.preserve_thinking`. Clear it explicitly.
         qwenPreserveThinking: false,
        }
        : {
         supportsDeveloperRole: false,
         supportsReasoningEffort: true,
        }),
     ...(m.thinkingLevelMap !== undefined
      ? { reasoningEffortMap: Object.fromEntries(Object.entries(m.thinkingLevelMap).filter(([, v]) => typeof v === "string")) }
      : {}),
     ...(m.requiresReasoningContentOnAssistantMessages !== undefined
      ? { requiresReasoningContentOnAssistantMessages: m.requiresReasoningContentOnAssistantMessages }
      : {}),
    },
   };
  }),
 };
}
/**
 * Main extension entrypoint
 */
export default async function(pi: ExtensionAPI): Promise<void> {
 logInfo("pi-freeflow extension initializing...");
 // This loaded copy's handle on the process-wide client (see client.ts).
 const clientHolder = {};
 retainClient(clientHolder);

 let actualPort: number;
 try {
  actualPort = await ensureClientDaemon();
 } catch (e) {
  logWarn("daemon ensure failed — using configured port", { error: String(e) });
  actualPort = getClientPort();
 }
 // Register static models immediately on boot so Pi/OMP picker is populated
 // with zero latency. Runtime-retired ids are dropped here too, so a restart
 // never resurrects a model that already answered a model-level death verdict.
 const registeredCatalog: RegisteredModel[] = ALL_MODELS
  .filter((m) => !isRetiredModelId(m.id))
  .map((m) => ({
   ...m,
   source: getModelUpstream(m.id),
  }));
 setAliveCatalog(registeredCatalog);
 const registerCatalog = (models: RegisteredModel[]): void => {

  pi.registerProvider(
   "freeflow",
   buildProviderConfig(models, actualPort),
  );
 };
 registerCatalog(registeredCatalog);
 const ensureDaemon = async (ui?: ExtensionUIContext): Promise<void> => {
  const reattach = (port: number): void => {
   if (port !== actualPort) {
    actualPort = port;
    registerCatalog(getAliveCatalog());
    logInfo(`Re-attached to proxy daemon on http://${HOST}:${port}`);
   }
  };
  try {
   reattach(await ensureClientDaemon());
   // Health probe before requests: one bounded respawn retry, then an
   // explicit proxy-down notice instead of per-model connect failures.
   const ready = await ensureProxyReady(actualPort);
   if (!ready.ok) {
    logWarn(ready.reason);
    try {
     ui?.notify?.(ready.reason, "error");
    } catch { }
   } else {
    reattach(ready.port);
   }
  } catch (e) {
   logWarn("proxy daemon re-attach failed", { error: String(e) });
  }
 };

 // 4. Background Catalog Refresh
 // Asynchronously probe live upstreams and update the provider if alive model list changes
 refreshCatalog(false)
  .then((aliveModels) => {
   if (aliveModels.length > 0) {
    setAliveCatalog(aliveModels);
     registerCatalog(aliveModels);
    logInfo(
     `Catalog refreshed: ${aliveModels.length} models verified active`,
    );
   }
  })
  .catch((err) => {
   logWarn("Background catalog refresh failed; retaining static catalog", {
    error: String(err),
   });
  });

 // 5. Register slash command
 const commandSpec = createCommandSpec(pi, (updatedModels) => {
  registerCatalog(updatedModels);
 });
 pi.registerCommand("freeflow", commandSpec);

 // 6. Lifecycle Listeners
 function isFreeFlowModelMatch(provider?: string, modelId?: string): boolean {
  if (provider === "freeflow") return true;
  if (typeof modelId === "string" && modelId.trim()) {
   const clean = modelId.trim();
   const canonical = resolveCanonicalModelId(clean);
   return (
    MODEL_MAP.has(clean) ||
    MODEL_MAP.has(canonical) ||
    getAliveCatalog().some((m) => m.id === clean || m.id === canonical)
   );
  }
  // When provider and modelId are not yet populated on session_start,
  // default to true so the widget is present when starting with freeflow
  if (!provider && !modelId) {
   return true;
  }
  return false;
 }

 pi.on?.("session_start", async (_event, ctx: ExtensionContext) => {
  retainClient(clientHolder);
  await ensureDaemon(ctx.ui);
  // The shared daemon may have auto-retired a model while this host was idle.
  // Re-register only when the retired registry actually changes the picker.
  const liveCatalog = getAliveCatalog();
  const activeCatalog = liveCatalog.filter((m) => !isRetiredModelId(m.id));
  if (activeCatalog.length !== liveCatalog.length) {
   setAliveCatalog(activeCatalog);
   registerCatalog(activeCatalog);
  }
  const freshRelayState = resolveRelayState();
  setStatusUi(ctx.ui);
  try { bindWidgetClick(ctx.ui); } catch { }

  // First-run onboarding: write the flag before notifying so a crash can
  // never re-fire the message; never block session start.
  try {
   if (!fs.existsSync(ONBOARDED_FLAG_FILE)) {
    fs.mkdirSync(path.dirname(ONBOARDED_FLAG_FILE), { recursive: true });
    fs.writeFileSync(ONBOARDED_FLAG_FILE, "1", "utf8");
    const hint =
     freshRelayState.relays.length > 0
      ? `Relay pool ready: ${freshRelayState.relays.length} relay(s). Run /freeflow for pool management.`
      : "Relay pool empty — direct mode. Run /freeflow deploy to add your own egress.";
    ctx.ui?.notify?.(
     `freeflow ready: ${ALL_MODELS.length} free models via local proxy ${HOST}:${actualPort}. ${hint}`,
     "info",
    );
   }
  } catch { }

  let provider: string | undefined;
  let modelId: string | undefined;
  if (ctx && typeof ctx === "object" && "model" in ctx && ctx.model && typeof ctx.model === "object") {
   const m = ctx.model;
   if ("provider" in m && typeof m.provider === "string") {
    provider = m.provider;
   }
   if ("id" in m && typeof m.id === "string") {
    modelId = m.id;
   }
  }
  const isFreeFlow = isFreeFlowModelMatch(provider, modelId);
  setFreeFlowModelActive(isFreeFlow);

  if (freshRelayState.mode !== "off") {
   freshRelayState.enabled = freshRelayState.relays.length > 0;
   setActiveRelayState(freshRelayState, false);
  }

  if (isFreeFlow) {
   updateStatusBar(ctx.ui);
  } else {
   ctx.ui?.setStatus?.("freeflow", undefined);
  }
  try { checkForUpdateInBackground(ctx.ui as unknown as ExtensionUIContext); } catch { }
 });
 pi.on?.("model_select", async (event, ctx: ExtensionContext) => {
  await ensureDaemon(ctx.ui);
  const freshRelayState = resolveRelayState();
  setStatusUi(ctx.ui);
  try { bindWidgetClick(ctx.ui); } catch { }
  let provider: string | undefined;
  let modelId: string | undefined;
  if (event && typeof event === "object" && "model" in event && event.model && typeof event.model === "object") {
   const m = event.model;
   if ("provider" in m && typeof m.provider === "string") {
    provider = m.provider;
   }
   if ("id" in m && typeof m.id === "string") {
    modelId = m.id;
   }
  } else if (ctx && typeof ctx === "object" && "model" in ctx && ctx.model && typeof ctx.model === "object") {
   const m = ctx.model;
   if ("provider" in m && typeof m.provider === "string") {
    provider = m.provider;
   }
   if ("id" in m && typeof m.id === "string") {
    modelId = m.id;
   }
  }
  const isFreeFlow = isFreeFlowModelMatch(provider, modelId);
  setFreeFlowModelActive(isFreeFlow);

  if (freshRelayState.mode !== "off") {
   freshRelayState.enabled = freshRelayState.relays.length > 0;
   setActiveRelayState(freshRelayState, false);
  }

  if (isFreeFlow) {
   updateStatusBar(ctx.ui);
  } else {
   ctx.ui?.setStatus?.("freeflow", undefined);
  }
 });
 pi.on?.("session_shutdown", async () => {
  stopLogsFollow();
  await releaseClient(clientHolder);
 });
}
