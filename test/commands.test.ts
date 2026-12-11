/**
 * Unit tests for CLI slash commands and TUI status bar
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { _setUpdateRestartDepsForTest, createCommandSpec, updateStatusBar } from "../src/commands.ts";
import { getClientPort } from "../src/client.ts";
import { DEBUG_STATE_FILE, LOG_FILE, PORT, RELAY_STATE_FILE } from "../src/config.ts";
import { getAliveCatalog, setAliveCatalog } from "../src/catalog.ts";
import { _resetDebugStateCacheForTest } from "../src/logger.ts";
import { clearSandboxFiles, withIsolatedSandboxFiles } from "./_sandbox-helpers.ts";
import {
	getActiveRelayState,
	setActiveRelayState,
} from "../src/relay-state.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionUIContext,
	RegisteredModel,
	RelayState,
} from "../src/types.ts";

async function withSavedDiskState(fn: () => Promise<void> | void): Promise<void> {
	const read = (p: string): string | null =>
		fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
	const mainBefore = read(RELAY_STATE_FILE);
	const bakBefore = read(`${RELAY_STATE_FILE}.bak`);
	try {
		await fn();
	} finally {
		const restore = (p: string, before: string | null): void => {
			if (before !== null) {
				fs.writeFileSync(p, before, "utf8");
			} else {
				try {
					fs.rmSync(p, { force: true });
				} catch {}
			}
		};
		restore(RELAY_STATE_FILE, mainBefore);
		restore(`${RELAY_STATE_FILE}.bak`, bakBefore);
	}
}

function createMockContext(): {
	ctx: ExtensionContext;
	notifications: Array<{ message: string; type?: string }>;
	statuses: Array<{ key: string; status?: string }>;
} {
	const notifications: Array<{ message: string; type?: string }> = [];
	const statuses: Array<{ key: string; status?: string }> = [];

	const ui: ExtensionUIContext = {
		notify(message: string, type?: "info" | "warning" | "error") {
			notifications.push({ message, type });
		},
		setStatus(key: string, status: string | undefined) {
			statuses.push({ key, status });
		},
		input(_prompt: string, defaultValue?: string) {
			return Promise.resolve(defaultValue || "");
		},
		select(_prompt: string, options: string[]) {
			return Promise.resolve(options[0]);
		},
	};

	return {
		ctx: { ui },
		notifications,
		statuses,
	};
}

const mockApi: ExtensionAPI = {
	registerProvider() {},
	registerCommand() {},
};

test("command spec: refresh reports partial source failure without claiming full success", async () => {
	await withIsolatedSandboxFiles(async () => {
		clearSandboxFiles();
		const before = getAliveCatalog();
		const realFetch = globalThis.fetch;
		globalThis.fetch = async (url) => {
			if (String(url).includes("api.kilo.ai")) {
				return new Response(JSON.stringify({ data: [{
					id: "particle-ai/particle-1:free",
					name: "Particle AI: Particle-1 (free)",
					isFree: true,
					pricing: { prompt: "0", completion: "0" },
					architecture: { input_modalities: ["text"], output_modalities: ["text"] },
					context_length: 1_048_576,
					top_provider: { max_completion_tokens: 131_072 },
					supported_parameters: ["tools", "reasoning"],
				}] }), { status: 200 });
			}
			return new Response("Zen down", { status: 503 });
		};
		let registered: RegisteredModel[] = [];
		try {
			const spec = createCommandSpec(mockApi, (models) => { registered = models; });
			const { ctx, notifications } = createMockContext();
			await spec.handler("refresh", ctx);
			const final = notifications.at(-1);
			assert.equal(final?.type, "warning");
			assert.match(final?.message ?? "", /Partial catalog refresh/);
			assert.match(final?.message ?? "", /Zen: HTTP 503/);
			assert.ok(registered.some((model) => model.id === "particle-ai/particle-1:free"));
		} finally {
			globalThis.fetch = realFetch;
			setAliveCatalog(before);
		}
	});
});

test("command spec: /freeflow add adds relay with custom short name", async () => {
	await withSavedDiskState(async () => {
		const state: RelayState = {
			enabled: true,
			url: "https://old.example.com",
			relays: [{ url: "https://old.example.com", label: "old-main" }],
		};
		setActiveRelayState(state, true);
		const spec = createCommandSpec(mockApi);
		const { ctx, notifications } = createMockContext();

		await spec.handler("add https://my-worker.workers.dev cf-sg", ctx);

		const curState = getActiveRelayState();
		assert.equal(curState.url, "https://my-worker.workers.dev");
		assert.equal(curState.relays.length, 2);
		assert.equal(curState.relays[1].label, "cf-sg");
		assert.ok(notifications.some((n) => n.message.includes("cf-sg")));
	});
});

test("command spec: /freeflow use switches by index and short name", async () => {
	await withSavedDiskState(async () => {
		const state: RelayState = {
			enabled: true,
			url: "https://relay1.example.com",
			relays: [
				{ url: "https://relay1.example.com", label: "r1" },
				{ url: "https://relay2.example.com", label: "cf-backup" },
			],
		};
		setActiveRelayState(state, true);

		const spec = createCommandSpec(mockApi);
		const { ctx } = createMockContext();

		// Use by alias
		await spec.handler("use cf-backup", ctx);
		assert.equal(getActiveRelayState().url, "https://relay2.example.com");

		// Use by 1-based index
		await spec.handler("use 1", ctx);
		assert.equal(getActiveRelayState().url, "https://relay1.example.com");
	});
});

test("command spec: /freeflow label renames saved relay", async () => {
	await withSavedDiskState(async () => {
		const state: RelayState = {
			enabled: true,
			url: "https://relay1.example.com",
			relays: [{ url: "https://relay1.example.com", label: "old-name" }],
		};
		setActiveRelayState(state, true);
		const spec = createCommandSpec(mockApi);
		const { ctx } = createMockContext();
		await spec.handler("label 1 super-relay", ctx);
		assert.equal(getActiveRelayState().relays[0].label, "super-relay");
	});
});

test("updateStatusBar displays short name in TUI format", () => {
	withSavedDiskState(() => {
		const state: RelayState = {
			mode: "on",
			enabled: true,
			url: "https://my-worker.workers.dev",
			relays: [
				{ url: "https://my-worker.workers.dev", label: "cf-edge" },
				{ url: "https://backup.vercel.app", label: "vercel-east" },
			],
		};
		setActiveRelayState(state, true);
		const { ctx, statuses } = createMockContext();
		updateStatusBar(ctx.ui);

		assert.ok(statuses.length > 0);
		const lastStatus = statuses[statuses.length - 1];
		assert.equal(lastStatus.key, "freeflow");
		assert.equal(lastStatus.status, "relay: ON | cf-edge 1/2");
	});
});
test("command spec: /freeflow logs --follow tails via setInterval 1s", async () => {
	const origSetInterval = globalThis.setInterval;
	const origClearInterval = globalThis.clearInterval;
	let capturedMs: number | null = null;
	let capturedFn: (() => void) | null = null;
	// @ts-ignore mock setInterval to capture 1s tail interval
	globalThis.setInterval = (fn: () => void, ms?: number) => {
		capturedFn = fn;
		capturedMs = ms ?? null;
		return 999 as unknown as NodeJS.Timeout;
	};
	// @ts-ignore mock clearInterval noop
	globalThis.clearInterval = (() => {}) as unknown as typeof clearInterval;
	const hadLog = fs.existsSync(LOG_FILE);
	const backup = hadLog ? fs.readFileSync(LOG_FILE, "utf8") : null;
	try {
		fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
		fs.writeFileSync(LOG_FILE, "[INFO] test log line 1\n[INFO] test log line 2\n");
		const spec = createCommandSpec(mockApi);
		const { ctx, notifications } = createMockContext();
		await spec.handler("logs --follow", ctx);
		assert.equal(capturedMs, 1000);
		assert.ok(capturedFn, "setInterval not called for --follow");
		assert.ok(notifications.length >= 1, "initial logs notify missing");
		// simulate new log arriving and interval tick notifies tail
		fs.writeFileSync(LOG_FILE, "[INFO] test log line 1\n[INFO] test log line 2\n[INFO] live tail line\n");
		const before = notifications.length;
		(capturedFn as unknown as () => void)!();
		assert.ok(notifications.length > before, "interval tick did not notify");
		assert.ok(notifications.some((n) => n.message.includes("live tail line")), "tail content not notified");
		// also verify -f alias triggers interval
		capturedMs = null;
		capturedFn = null;
		const { ctx: ctx2, notifications: n2 } = createMockContext();
		await spec.handler("logs -f", ctx2);
		assert.equal(capturedMs, 1000);
		assert.ok(capturedFn);
		assert.ok(n2.length >= 1);
	} finally {
		globalThis.setInterval = origSetInterval;
		globalThis.clearInterval = origClearInterval;
		if (hadLog && backup !== null) {
			fs.writeFileSync(LOG_FILE, backup);
		} else if (!hadLog) {
			try { fs.unlinkSync(LOG_FILE); } catch {}
		}
	}
});

/**
 * `lower in LOG_LEVEL_ORDER` walks the prototype chain: an Object.prototype key
 * (constructor, __proto__, …) read as a level and silently filtered every line
 * out. Only emitted levels may act as a level filter; anything else is unknown
 * and defaults to info, exactly like "boguslevel".
 */
test("command spec: /freeflow logs does not treat a prototype key as a log level", async () => {
	const hadLog = fs.existsSync(LOG_FILE);
	const backup = hadLog ? fs.readFileSync(LOG_FILE, "utf8") : null;
	try {
		fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
		fs.writeFileSync(LOG_FILE, "[DEBUG] debug noise line\n[INFO] important info line\n[ERROR] error line\n");
		const spec = createCommandSpec(mockApi);
		const { ctx, notifications } = createMockContext();

		await spec.handler("logs constructor", ctx);

		const header = notifications.find((n) => n.message.includes("logs ("));
		assert.ok(header, `logs must emit a header, got: ${JSON.stringify(notifications)}`);
		assert.ok(
			header.message.includes("level=info"),
			`an unknown token must default to info, got: ${header.message}`,
		);
		assert.ok(
			header.message.includes("[INFO] important info line"),
			"the info line must survive the filter",
		);
		assert.ok(
			!notifications.some((n) => n.message.includes("level=constructor")),
			"a prototype key must never become a level filter",
		);
	} finally {
		if (hadLog && backup !== null) {
			fs.writeFileSync(LOG_FILE, backup);
		} else if (!hadLog) {
			try { fs.unlinkSync(LOG_FILE); } catch {}
		}
	}
});

/**
 * Make the /freeflow update environment deterministic for one test: package
 * managers on PATH, the release version and the three restart dependencies.
 * The update command probes the real PATH for host/global managers, so omp/pi/
 * npm shims go first on PATH — they are never executed (the step runner is
 * injected), they only answer the availability probe. The releases fetch is
 * stubbed, and _setUpdateRestartDepsForTest swaps the step runner, the
 * attached-port lookup and the killer, which the suite cannot stub as direct
 * imports. Everything is restored on the way out.
 */
async function withDeterministicUpdateEnv(
	deps: NonNullable<Parameters<typeof _setUpdateRestartDepsForTest>[0]> & {
		initialVersion?: string;
		withGitDir?: boolean;
	},
	fn: (ctx: { packageRoot: string; managedRoot: string; writeInstalledVersion: (version: string) => void }) => Promise<void>,
): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-freeflow-update-shim-"));
	const managedRoot = path.join(dir, "host-npm");
	const packageRoot = path.join(managedRoot, "node_modules", "pi-freeflow");
	fs.mkdirSync(path.join(packageRoot, "extensions"), { recursive: true });
	fs.writeFileSync(path.join(packageRoot, "extensions", "index.ts"), "export {};\n", "utf8");
	const writeInstalledVersion = (version: string): void => {
		fs.writeFileSync(
			path.join(packageRoot, "package.json"),
			JSON.stringify({ name: "pi-freeflow", version }),
			"utf8",
		);
	};
	writeInstalledVersion(deps.initialVersion ?? "1.48.0");
	if (deps.withGitDir) fs.mkdirSync(path.join(packageRoot, ".git"), { recursive: true });
	const prevPath = process.env["PATH"];
	const realFetch = globalThis.fetch;
	try {
		for (const cmd of ["omp", "pi", "npm"]) {
			if (process.platform === "win32") {
				fs.writeFileSync(path.join(dir, `${cmd}.cmd`), "@echo off\r\nexit /b 0\r\n");
			} else {
				fs.writeFileSync(path.join(dir, cmd), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			}
		}
		process.env["PATH"] = dir + path.delimiter + (prevPath ?? "");
		globalThis.fetch = (async (input: unknown) => {
			const url = String(input);
			if (url.includes("/releases/latest")) {
				// The releases check reads the tag the redirect landed on.
				return { ok: true, url: "https://github.com/trefeon/pi-freeflow/releases/tag/v99.0.0" };
			}
			// The tarball download: any non-empty body is enough here, because
			// the install step itself is injected.
			return { ok: true, arrayBuffer: async () => new Uint8Array([31, 139, 8, 0]).buffer };
		}) as unknown as typeof fetch;
		_setUpdateRestartDepsForTest({
			ensureDaemon: () => Promise.resolve(PORT),
			packageRoot,
			npmGlobalRoot: null,
			bunGlobalRoot: null,
			...deps,
		});
		await fn({ packageRoot, managedRoot, writeInstalledVersion });
	} finally {
		_setUpdateRestartDepsForTest(null);
		globalThis.fetch = realFetch;
		if (prevPath === undefined) delete process.env["PATH"];
		else process.env["PATH"] = prevPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// /freeflow update restarts the proxy the session is actually attached to —
// getClientPort() || PORT, never the base port alone — so a walked port cannot
// leave a stale daemon serving the old build. Deleting the kill from the
// handler fails these tests; an unconditional kill fails the failed-update case.
test("command spec: /freeflow update targets the loaded managed root and kills the attached proxy port", async () => {
	const walkedPort = PORT + 1; // any port other than the base one
	const killed: number[] = [];
	const ran: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
	const events: string[] = [];
	let bumpInstalledVersion: ((v: string) => void) | null = null;
	await withDeterministicUpdateEnv(
		{
			runUpdateStep: (cmd, args, _ctx, opts) => {
				ran.push({ cmd, args, cwd: opts?.cwd });
				bumpInstalledVersion?.("99.0.0");
				return Promise.resolve(0);
			},
			resolveAttachedPort: () => walkedPort,
			killAttachedPort: (port) => {
				killed.push(port);
				events.push("kill");
				return Promise.resolve(true);
			},
		},
		async ({ managedRoot, writeInstalledVersion }) => {
			bumpInstalledVersion = writeInstalledVersion;
			const spec = createCommandSpec(mockApi);
			const { ctx, notifications } = createMockContext();
			const uiNotify = ctx.ui.notify.bind(ctx.ui);
			ctx.ui.notify = (message, type) => {
				events.push(`notify:${message}`);
				return uiNotify(message, type);
			};

			await spec.handler("update", ctx);

			assert.equal(ran.length, 1, "the update step must run once before the restart");
			assert.equal(ran[0]!.cmd, "npm");
			assert.equal(ran[0]!.cwd, managedRoot, "host-managed npm root must be targeted via cwd");
			assert.ok(!ran[0]!.args.includes("-g"), "host-managed root must never run a global -g install");
			assert.ok(ran[0]!.args.includes("--legacy-peer-deps"), "managed npm install must pass --legacy-peer-deps");
			assert.deepEqual(
				killed,
				[walkedPort],
				"a successful update must kill the process holding the attached port, not the base one",
			);
			const restarted = events.findIndex((e) => e.includes("restarted proxy daemon"));
			assert.ok(restarted >= 0, "a successful update must announce the restart");
			assert.ok(
				events.indexOf("kill") >= 0 && events.indexOf("kill") < restarted,
				"the kill must happen before the restart is announced",
			);
			assert.ok(
				notifications.some((n) => n.message.includes("99.0.0")),
				"the update must report the version it moved to",
			);
		},
	);
});

test("command spec: /freeflow update restarts on getClientPort() with no walked port", async () => {
	const killed: number[] = [];
	let bumpInstalledVersion: ((v: string) => void) | null = null;
	await withDeterministicUpdateEnv(
		{
			runUpdateStep: () => {
				bumpInstalledVersion?.("99.0.0");
				return Promise.resolve(0);
			},
			killAttachedPort: (port) => {
				killed.push(port);
				return Promise.resolve(true);
			},
		},
		async ({ writeInstalledVersion }) => {
			bumpInstalledVersion = writeInstalledVersion;
			const spec = createCommandSpec(mockApi);
			const { ctx } = createMockContext();

			await spec.handler("update", ctx);

			assert.deepEqual(
				killed,
				[getClientPort() || PORT],
				"the default restart target is the attached client port, else the base port",
			);
		},
	);
});

test("command spec: /freeflow update fails loudly and skips restart when the loaded tree stays on the old version (issue #144)", async () => {
	const killed: number[] = [];
	await withDeterministicUpdateEnv(
		{
			// Simulates a split install: command exits 0 but does NOT update packageRoot/package.json.
			runUpdateStep: () => Promise.resolve(0),
			resolveAttachedPort: () => PORT + 1,
			killAttachedPort: (port) => {
				killed.push(port);
				return Promise.resolve(true);
			},
		},
		async ({ packageRoot }) => {
			const spec = createCommandSpec(mockApi);
			const { ctx, notifications } = createMockContext();

			await spec.handler("update", ctx);

			assert.deepEqual(killed, [], "daemon must not restart when the loaded copy did not advance");
			assert.equal(
				notifications.some((n) => n.message.includes("restarted proxy daemon")),
				false,
				mustNotClaimSuccess(notifications),
			);
			assert.ok(
				notifications.some(
					(n) =>
						n.type === "warning" &&
						n.message.includes(packageRoot) &&
						n.message.includes("1.48.0"),
				),
				"warning must name the loaded path and the version still on disk",
			);
		},
	);
});

function mustNotClaimSuccess(notifications: Array<{ message: string; type?: string }>): string {
	return `must not claim restart success on an unchanged install, got: ${JSON.stringify(notifications)}`;
}

test("command spec: /freeflow update skips installing over a git checkout", async () => {
	const killed: number[] = [];
	let stepCalled = false;
	await withDeterministicUpdateEnv(
		{
			withGitDir: true,
			runUpdateStep: () => {
				stepCalled = true;
				return Promise.resolve(0);
			},
			killAttachedPort: (port) => {
				killed.push(port);
				return Promise.resolve(true);
			},
		},
		async () => {
			const spec = createCommandSpec(mockApi);
			const { ctx, notifications } = createMockContext();

			await spec.handler("update", ctx);

			assert.equal(stepCalled, false, "must never run an updater against a .git checkout");
			assert.deepEqual(killed, [], "must not restart daemon for a skipped git checkout");
			assert.ok(
				notifications.some((n) => n.message.includes("git pull")),
				"must direct git checkouts to git pull",
			);
		},
	);
});

test("command spec: /freeflow update leaves the live daemon alone when the updater fails", async () => {
	const killed: number[] = [];
	await withDeterministicUpdateEnv(
		{
			runUpdateStep: () => Promise.resolve(1),
			resolveAttachedPort: () => PORT + 1,
			killAttachedPort: (port) => {
				killed.push(port);
				return Promise.resolve(true);
			},
		},
		async () => {
			const spec = createCommandSpec(mockApi);
			const { ctx, notifications } = createMockContext();

			await spec.handler("update", ctx);

			assert.deepEqual(killed, [], "a failed update must not kill the running proxy daemon");
			assert.ok(
				notifications.some((n) => n.type === "warning" && n.message.includes("Update failed")),
				"a failed update must report the failure instead of restarting",
			);
		},
	);
});

test("command spec: /freeflow url with a rejected URL warns instead of throwing", async () => {
	await withSavedDiskState(async () => {
		setActiveRelayState(
			{
				enabled: true,
				url: "https://relay1.example.com",
				relays: [{ url: "https://relay1.example.com", label: "relay1" }],
			},
			false,
		);
		const spec = createCommandSpec(mockApi);
		const { ctx, notifications } = createMockContext();

		await spec.handler("url http://127.0.0.1:9999", ctx);

		const warn = notifications.find((n) => n.type === "warning");
		assert.ok(warn, "a rejected relay URL must notify a warning, not throw at the host");
		assert.match(warn.message, /Relay URL rejected/);
		const after = getActiveRelayState();
		assert.equal(after.url, "https://relay1.example.com", "active relay must not change");
		assert.equal(after.relays.length, 1, "a rejected URL must not be saved");
	});
});

test("command spec: /freeflow add (interactive) warns on a rejected URL", async () => {
	await withSavedDiskState(async () => {
		setActiveRelayState({ enabled: true, url: "", relays: [] }, false);
		const spec = createCommandSpec(mockApi);
		const notifications: Array<{ message: string; type?: string }> = [];
		const answers = ["http://127.0.0.1:9999", "loopback"];
		const ui: ExtensionUIContext = {
			notify(message, type) {
				notifications.push({ message, type });
			},
			setStatus() {},
			input: () => Promise.resolve(answers.shift() ?? ""),
			select: (_prompt, options) => Promise.resolve(options[0]),
		};

		await spec.handler("add", { ui });

		const warn = notifications.find((n) => n.type === "warning");
		assert.ok(warn, "the interactive picker must surface the rejection as a warning");
		assert.match(warn.message, /Relay URL rejected/);
		assert.equal(getActiveRelayState().relays.length, 0, "a rejected URL must not be saved");
	});
});

test("command spec: /freeflow debug reports the effective level, not the raw fields", async () => {
	const hadState = fs.existsSync(DEBUG_STATE_FILE);
	const stateBefore = hadState ? fs.readFileSync(DEBUG_STATE_FILE, "utf8") : null;
	const envDebug = process.env.FREEFLOW_DEBUG;
	const envLevel = process.env.FREEFLOW_LOG_LEVEL;
	const report = async (env: { debug?: string; level?: string }): Promise<string> => {
		if (env.debug === undefined) delete process.env.FREEFLOW_DEBUG;
		else process.env.FREEFLOW_DEBUG = env.debug;
		if (env.level === undefined) delete process.env.FREEFLOW_LOG_LEVEL;
		else process.env.FREEFLOW_LOG_LEVEL = env.level;
		_resetDebugStateCacheForTest();
		const spec = createCommandSpec(mockApi);
		const { ctx, notifications } = createMockContext();
		await spec.handler("debug", ctx);
		return notifications[notifications.length - 1].message;
	};
	try {
		// Fresh install: nothing is persisted and the logger runs at debug.
		fs.rmSync(DEBUG_STATE_FILE, { force: true });
		const fresh = await report({});
		assert.match(fresh, /Debug status: debug/, "a fresh install runs at debug");
		assert.match(fresh, /isDebug=true/);
		assert.ok(!fresh.includes("Debug status: info"), "the raw-file default must not override the effective level");

		// FREEFLOW_DEBUG opts into debug without any persisted field.
		assert.match(await report({ debug: "1" }), /Debug status: debug/);

		// An explicit level still wins.
		const warn = await report({ level: "warn" });
		assert.match(warn, /Debug status: warn/);
		assert.match(warn, /isDebug=false/);
	} finally {
		if (envDebug === undefined) delete process.env.FREEFLOW_DEBUG;
		else process.env.FREEFLOW_DEBUG = envDebug;
		if (envLevel === undefined) delete process.env.FREEFLOW_LOG_LEVEL;
		else process.env.FREEFLOW_LOG_LEVEL = envLevel;
		_resetDebugStateCacheForTest();
		if (stateBefore !== null) fs.writeFileSync(DEBUG_STATE_FILE, stateBefore, "utf8");
		else fs.rmSync(DEBUG_STATE_FILE, { force: true });
	}
});

test("command spec: description and completions list every implemented subcommand", () => {
	const spec = createCommandSpec(mockApi);
	const description = String(spec.description);
	const completions = (spec.getArgumentCompletions?.("") ?? []).map((c) => c.value);
	for (const sub of ["kill", "stop", "shutdown", "url", "models", "reload", "trace", "cline signout", "cline switch"]) {
		assert.ok(completions.includes(sub), `completions must offer '${sub}'`);
	}
	for (const syntax of ["kill|stop|shutdown", "url [value]", "models|reload", "trace [reqId]", "debug on|off|level <level>", "cline signout|switch"]) {
		assert.ok(description.includes(syntax), `description must document '${syntax}'`);
	}
});
