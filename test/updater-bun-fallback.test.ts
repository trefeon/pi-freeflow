/**
 * Bun-aware /freeflow update fallback: when npm is missing from PATH but bun
 * is present, the update command must attempt the equivalent bun global
 * install instead of failing with an npm-only manual hint.
 *
 * Every step installs a local release tarball (npm 12 refuses remote
 * specifiers), so the manager steps are pinned against a file path.
 *
 * Covers:
 * 1. Manager preference: npm wins when present, bun covers npm-missing
 *    machines, neither leaves the previous manual hint in place.
 * 2. PATH probing: a shimmed binary on PATH reads available, an unknown or
 *    broken binary reads unavailable.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	applyUnpackedTarballUpdate,
	installTarballUpdate,
	isCommandAvailable,
	performAutoUpdate,
	probeCommandsAvailable,
	selectGlobalUpdatePlan,
	selectUpdatePlan,
	verifyInstalledVersion,
} from "../src/updater.ts";
import { getLocalVersion, isGitCheckout, runUpdateStep } from "../src/update-core.ts";

const SPEC = path.join(os.tmpdir(), "pi-freeflow-9.9.9.tgz");

// ── 1. Manager preference ────────────────────────────────────────────────

test("npm is preferred whenever it is on PATH", () => {
	const expected = {
		cmd: "npm",
		args: ["i", "-g", SPEC],
		manual: `npm i -g ${SPEC}`,
	};
	assert.deepEqual(
		selectGlobalUpdatePlan({ npmAvailable: true, bunAvailable: true, spec: SPEC }),
		expected,
		"npm must win when both managers are present (legacy behavior unchanged)",
	);
	assert.deepEqual(
		selectGlobalUpdatePlan({ npmAvailable: true, bunAvailable: false, spec: SPEC }),
		expected,
		"npm-only machines must keep the legacy npm install step",
	);
});

test("bun covers npm-missing machines with the equivalent global command", () => {
	assert.deepEqual(
		selectGlobalUpdatePlan({ npmAvailable: false, bunAvailable: true, spec: SPEC }),
		{ cmd: "bun", args: ["add", "-g", SPEC], manual: `bun add -g ${SPEC}` },
		"bun-only machines must get the bun global install step, not an npm-only hint",
	);
});

test("no manager on PATH leaves the previous manual hint in place", () => {
	assert.equal(
		selectGlobalUpdatePlan({ npmAvailable: false, bunAvailable: false, spec: SPEC }),
		null,
		"with neither manager the caller must keep its previous manual hint",
	);
});

// ── 2. PATH probing ──────────────────────────────────────────────────────

test("isCommandAvailable rejects unknown binaries", () => {
	assert.equal(isCommandAvailable("definitely-not-a-pi-freeflow-cmd"), false);
	assert.equal(isCommandAvailable("not a binary"), false, "names outside binary syntax must never spawn");
});

test("isCommandAvailable follows PATH for working and broken shims", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-freeflow-updater-probe-"));
	const prevPath = process.env["PATH"];
	const stem = "pfshim" + process.pid;
	try {
		const okName = process.platform === "win32" ? stem + "-ok.cmd" : stem + "-ok";
		const badName = process.platform === "win32" ? stem + "-bad.cmd" : stem + "-bad";
		if (process.platform === "win32") {
			fs.writeFileSync(path.join(dir, okName), "@echo off" + "\r\n" + "exit /b 0" + "\r\n");
			fs.writeFileSync(path.join(dir, badName), "@echo off" + "\r\n" + "exit /b 3" + "\r\n");
		} else {
			fs.writeFileSync(path.join(dir, okName), "#!/bin/sh" + "\n" + "exit 0" + "\n", { mode: 0o755 });
			fs.writeFileSync(path.join(dir, badName), "#!/bin/sh" + "\n" + "exit 3" + "\n", { mode: 0o755 });
		}
		process.env["PATH"] = dir + path.delimiter + (prevPath ?? "");
		assert.equal(isCommandAvailable(stem + "-ok"), true, "shim exiting 0 must read available");
		assert.equal(isCommandAvailable(stem + "-bad"), false, "shim exiting nonzero must read unavailable");
		assert.equal(isCommandAvailable(stem + "-missing"), false, "absent binary must read unavailable");
	} finally {
		if (prevPath === undefined) delete process.env["PATH"];
		else process.env["PATH"] = prevPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ── 3. Async update-step runner (src/update-core.ts) ───────────────────────
//
// Installs used to run through spawnSync, which froze the host TUI for the
// whole install when auto-update fired from extension activation, and reported
// a signal-killed child as success.

test("runUpdateStep resolves the exit code without blocking the event loop", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ff-step-"));
	try {
		// The child genuinely sleeps: the point is that the RUNNER never blocks
		// the parent loop, so a deterministic fake clock cannot express it.
		const slow = path.join(dir, "slow.mjs");
		fs.writeFileSync(slow, "setTimeout(function(){process.exit(0);},300);\n", "utf8");
		const order: string[] = [];
		const step = runUpdateStep(process.execPath, [slow], { timeoutMs: 20_000 }).then((code) => {
			order.push(`step:${code}`);
			return code;
		});
		// setImmediate fires in the check phase of the current turn: under the
		// old spawnSync runner it could not run before the child exited.
		await new Promise<void>((resolve) => {
			setImmediate(() => {
				order.push("immediate");
				resolve();
			});
		});
		assert.equal(await step, 0, "a clean exit must resolve 0");
		assert.equal(
			order[0],
			"immediate",
			`the event loop must stay free while a step runs, got: ${order.join(",")}`,
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("runUpdateStep streams the step's output lines", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ff-step-"));
	try {
		const noisy = path.join(dir, "noisy.mjs");
		fs.writeFileSync(noisy, "console.log('installing');\nconsole.log('done');\n", "utf8");
		const lines: string[] = [];
		const code = await runUpdateStep(process.execPath, [noisy], {
			timeoutMs: 20_000,
			onOutput: (line) => lines.push(line),
		});
		assert.equal(code, 0);
		assert.ok(lines.includes("installing") && lines.includes("done"), `output not streamed: ${JSON.stringify(lines)}`);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("runUpdateStep reports a signal-killed step as a failure, never as success", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ff-step-"));
	try {
		const killed = path.join(dir, "killed.mjs");
		fs.writeFileSync(killed, "process.kill(process.pid, 'SIGKILL');\n", "utf8");
		// close() reports code null for a signal death: resolving 0 there made a
		// killed install print success for /freeflow update.
		assert.equal(
			await runUpdateStep(process.execPath, [killed], { timeoutMs: 20_000 }),
			1,
			"a child killed by a signal must not resolve as exit code 0",
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("runUpdateStep kills a step that overruns its timeout and reports why", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ff-step-"));
	try {
		const hung = path.join(dir, "hung.mjs");
		// A real overrun measured against the platform clock is the behaviour
		// under test (the runner's own timeout), so fake timers cannot drive it.
		fs.writeFileSync(hung, "setTimeout(function(){},3000);\n", "utf8");
		const warnings: string[] = [];
		const code = await runUpdateStep(process.execPath, [hung], {
			timeoutMs: 400,
			onWarning: (message) => warnings.push(message),
		});
		assert.equal(code, 1, "a timed-out step must fail");
		assert.ok(
			warnings.some((message) => message.includes("timed out after 400ms")),
			`the timeout must be reported, got: ${JSON.stringify(warnings)}`,
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("runUpdateStep reports a step it cannot launch as a failure", async () => {
	const warnings: string[] = [];
	const code = await runUpdateStep("definitely-not-a-pi-freeflow-cmd", ["--version"], {
		timeoutMs: 10_000,
		onWarning: (message) => warnings.push(message),
	});
	assert.equal(code, 1, "a step that cannot be launched must fail");
	// Under a Windows shell the unknown command is answered by cmd.exe (exit 1)
	// instead of emitting a spawn error, so only POSIX gets the warning.
	if (process.platform !== "win32") {
		assert.ok(
			warnings.some((message) => message.includes("failed")),
			`the spawn failure must be reported, got: ${JSON.stringify(warnings)}`,
		);
	}
});

test("probeCommandsAvailable matches the sync probe without blocking", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-freeflow-async-probe-"));
	const prevPath = process.env["PATH"];
	const stem = "pfprobe" + process.pid;
	try {
		const okName = process.platform === "win32" ? stem + "-ok.cmd" : stem + "-ok";
		if (process.platform === "win32") {
			fs.writeFileSync(path.join(dir, okName), "@echo off" + "\r\n" + "exit /b 0" + "\r\n");
		} else {
			fs.writeFileSync(path.join(dir, okName), "#!/bin/sh" + "\n" + "exit 0" + "\n", { mode: 0o755 });
		}
		process.env["PATH"] = dir + path.delimiter + (prevPath ?? "");
		let probedSettled = false;
		const probed = probeCommandsAvailable([stem + "-ok", "definitely-not-a-pi-freeflow-cmd", "not a binary"]).then(
			(results) => {
				probedSettled = true;
				return results;
			},
		);
		let immediateRan = false;
		const gate = Promise.withResolvers<void>();
		setImmediate(() => {
			immediateRan = true;
			gate.resolve();
		});
		await gate.promise;
		const results = await probed;
		assert.deepEqual(results, [true, false, false], "shim ok, unknown no, invalid name no");
		assert.ok(immediateRan, "event loop must keep running while probes are in flight");
		// The async probe must agree with the sync probe, which stays usable
		// for the foreground path; checked after the await so no ordering
		// between the setImmediate callback and probe settlement is assumed.
		assert.equal(probedSettled, true, "probes must have settled");
		assert.equal(isCommandAvailable(stem + "-ok"), true, "sync probe still resolves the shim");
	} finally {
		if (prevPath === undefined) delete process.env["PATH"];
		else process.env["PATH"] = prevPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ── 4. Target-aware update plans & in-place verification (issue #144) ────────

test("selectUpdatePlan targets global, host-managed npm/OMP roots, and unpacked dirs", () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "ff-plan-"));
	try {
		const npmGlobal = path.join(base, "homebrew", "lib", "node_modules");
		const bunGlobal = path.join(base, ".bun", "install", "global", "node_modules");
		const globalNpmPkg = path.join(npmGlobal, "pi-freeflow");
		const globalBunPkg = path.join(bunGlobal, "pi-freeflow");
		const piManagedRoot = path.join(base, ".pi", "agent", "npm");
		const piManagedPkg = path.join(piManagedRoot, "node_modules", "pi-freeflow");
		const ompManagedRoot = path.join(base, ".omp", "plugins");
		const ompManagedPkg = path.join(ompManagedRoot, "node_modules", "pi-freeflow");
		const unpackedPkg = path.join(base, "downloads", "package");

		// 1. Inside npm global prefix -> keeps npm i -g
		const p1 = selectUpdatePlan({
			packageRoot: globalNpmPkg,
			spec: SPEC,
			npmAvailable: true,
			bunAvailable: true,
			npmGlobalRoot: npmGlobal,
			bunGlobalRoot: bunGlobal,
		});
		assert.equal(p1?.kind, "global");
		if (p1?.kind === "global") {
			assert.equal(p1.cmd, "npm");
			assert.deepEqual(p1.args, ["i", "-g", SPEC]);
		}

		// 2. Inside bun global prefix -> keeps bun add -g
		const p2 = selectUpdatePlan({
			packageRoot: globalBunPkg,
			spec: SPEC,
			npmAvailable: true,
			bunAvailable: true,
			npmGlobalRoot: npmGlobal,
			bunGlobalRoot: bunGlobal,
		});
		assert.equal(p2?.kind, "global");
		if (p2?.kind === "global") {
			assert.equal(p2.cmd, "bun");
			assert.deepEqual(p2.args, ["add", "-g", SPEC]);
		}

		// 3. Host-managed Pi npm root -> installs into ~/.pi/agent/npm, NOT global
		const p3 = selectUpdatePlan({
			packageRoot: piManagedPkg,
			spec: SPEC,
			npmAvailable: true,
			bunAvailable: true,
			npmGlobalRoot: npmGlobal,
			bunGlobalRoot: bunGlobal,
		});
		assert.equal(p3?.kind, "managed-npm");
		if (p3?.kind === "managed-npm") {
			assert.equal(p3.cmd, "npm");
			assert.equal(p3.cwd, piManagedRoot);
			assert.ok(!p3.args.includes("-g"), "managed root must never pass -g");
			assert.ok(p3.args.includes("--prefix"));
			assert.ok(p3.args.includes("--no-save"));
			assert.ok(p3.args.includes("--legacy-peer-deps"));
			assert.ok(p3.args.includes(SPEC));
		}

		// 4. Host-managed OMP plugin root on bun-only host -> bun add in ~/.omp/plugins
		const p4 = selectUpdatePlan({
			packageRoot: ompManagedPkg,
			spec: SPEC,
			npmAvailable: false,
			bunAvailable: true,
			npmGlobalRoot: npmGlobal,
			bunGlobalRoot: bunGlobal,
		});
		assert.equal(p4?.kind, "managed-npm");
		if (p4?.kind === "managed-npm") {
			assert.equal(p4.cmd, "bun");
			assert.equal(p4.cwd, ompManagedRoot);
			assert.deepEqual(p4.args, ["add", SPEC]);
		}

		// 5. Plain unpacked directory (pi install ./package) -> unpacks in place
		const p5 = selectUpdatePlan({
			packageRoot: unpackedPkg,
			spec: SPEC,
			npmAvailable: true,
			bunAvailable: true,
			npmGlobalRoot: npmGlobal,
			bunGlobalRoot: bunGlobal,
		});
		assert.equal(p5?.kind, "unpacked");
		if (p5?.kind === "unpacked") {
			assert.equal(p5.targetRoot, unpackedPkg);
			assert.equal(p5.tarball, SPEC);
		}

		// 6. Nested package under a global prefix must NOT match global npm i -g
		const nestedUnderGlobal = path.join(npmGlobal, "other-host", "node_modules", "pi-freeflow");
		const p6 = selectUpdatePlan({
			packageRoot: nestedUnderGlobal,
			spec: SPEC,
			npmAvailable: true,
			bunAvailable: true,
			npmGlobalRoot: npmGlobal,
			bunGlobalRoot: bunGlobal,
		});
		assert.equal(p6?.kind, "managed-npm");
		if (p6?.kind === "managed-npm") {
			assert.equal(p6.cwd, path.join(npmGlobal, "other-host"));
		}

		// 7. npm global root with only bun available must NOT cross-install to bun -g
		const p7 = selectUpdatePlan({
			packageRoot: globalNpmPkg,
			spec: SPEC,
			npmAvailable: false,
			bunAvailable: true,
			npmGlobalRoot: npmGlobal,
			bunGlobalRoot: bunGlobal,
		});
		assert.equal(p7?.kind, "managed-npm");
		if (p7?.kind === "managed-npm") {
			assert.equal(p7.cmd, "bun");
			assert.equal(p7.cwd, path.dirname(npmGlobal));
			assert.ok(!p7.args.includes("-g"), "must not cross-install into bun global prefix");
		}
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("installTarballUpdate unpacks a real release tarball into a plain unpacked directory and preserves node_modules", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "ff-unpack-"));
	try {
		// Build a real .tgz carrying package/ at version 2.0.0
		const buildRoot = path.join(base, "build");
		const pkgSrc = path.join(buildRoot, "package");
		fs.mkdirSync(path.join(pkgSrc, "src"), { recursive: true });
		fs.mkdirSync(path.join(pkgSrc, "extensions"), { recursive: true });
		fs.writeFileSync(
			path.join(pkgSrc, "package.json"),
			JSON.stringify({ name: "pi-freeflow", version: "2.0.0", dependencies: { undici: "7.30.1" } }),
		);
		fs.writeFileSync(path.join(pkgSrc, "src", "index.ts"), "export const v = '2.0.0';\n");
		fs.writeFileSync(path.join(pkgSrc, "extensions", "index.ts"), "export {};\n");
		const tarball = path.join(buildRoot, "pi-freeflow-2.0.0.tgz");
		const packCode = await runUpdateStep("tar", ["-czf", "pi-freeflow-2.0.0.tgz", "package"], {
			cwd: buildRoot,
			timeoutMs: 30_000,
		});
		assert.equal(packCode, 0, "fixture tarball must pack cleanly");

		// Existing unpacked install at 1.48.0 with a stale source file and preserved node_modules
		const target = path.join(base, "installed-package");
		fs.mkdirSync(path.join(target, "src"), { recursive: true });
		fs.mkdirSync(path.join(target, "extensions"), { recursive: true });
		fs.mkdirSync(path.join(target, "node_modules", "undici"), { recursive: true });
		fs.writeFileSync(
			path.join(target, "package.json"),
			JSON.stringify({ name: "pi-freeflow", version: "1.48.0", dependencies: { undici: "7.30.1" } }),
		);
		fs.writeFileSync(path.join(target, "src", "index.ts"), "export const v = '1.48.0';\n");
		fs.writeFileSync(path.join(target, "src", "stale.ts"), "export const stale = true;\n");
		fs.writeFileSync(path.join(target, "extensions", "index.ts"), "export {};\n");
		fs.writeFileSync(path.join(target, "node_modules", "undici", "sentinel.txt"), "keep\n");

		const outcome = await installTarballUpdate({
			packageRoot: target,
			tarball,
			latest: "2.0.0",
			beforeVersion: "1.48.0",
			npmAvailable: false,
			bunAvailable: false,
		});
		assert.equal(outcome.ok, true, `unpacked update must succeed, got: ${JSON.stringify(outcome)}`);
		if (outcome.ok) {
			assert.equal(outcome.plan.kind, "unpacked");
			assert.equal(outcome.version, "2.0.0");
		}
		assert.equal(getLocalVersion(target), "2.0.0", "loaded package.json must advance to 2.0.0");
		assert.equal(fs.readFileSync(path.join(target, "src", "index.ts"), "utf8"), "export const v = '2.0.0';\n");
		assert.equal(fs.existsSync(path.join(target, "src", "stale.ts")), false, "removed files must not linger");
		assert.equal(
			fs.readFileSync(path.join(target, "node_modules", "undici", "sentinel.txt"), "utf8"),
			"keep\n",
			"existing node_modules must be preserved",
		);
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("updater refuses symlinks, git checkouts, and non-pi-freeflow directories", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "ff-guards-"));
	try {
		// 1. Git checkout (.git directory)
		const gitDir = path.join(base, "git-checkout");
		fs.mkdirSync(path.join(gitDir, ".git"), { recursive: true });
		fs.writeFileSync(path.join(gitDir, "package.json"), JSON.stringify({ name: "pi-freeflow", version: "1.48.0" }));
		assert.equal(isGitCheckout(gitDir), true);
		const gitRes = await installTarballUpdate({
			packageRoot: gitDir,
			tarball: SPEC,
			latest: "2.0.0",
			beforeVersion: "1.48.0",
			npmAvailable: true,
			bunAvailable: true,
		});
		assert.equal(gitRes.ok, false);
		if (!gitRes.ok) assert.match(gitRes.error, /git checkout/i);

		// 2. Git worktree (.git file)
		const wtDir = path.join(base, "git-worktree");
		fs.mkdirSync(wtDir, { recursive: true });
		fs.writeFileSync(path.join(wtDir, ".git"), "gitdir: ../somewhere\n");
		assert.equal(isGitCheckout(wtDir), true);

		// 3. Symlinked package root (omp plugin link)
		const realDir = path.join(base, "real-pkg");
		fs.mkdirSync(path.join(realDir, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(realDir, "extensions", "index.ts"), "export {};\n");
		fs.writeFileSync(path.join(realDir, "package.json"), JSON.stringify({ name: "pi-freeflow", version: "1.48.0" }));
		const linkDir = path.join(base, "linked-pkg");
		fs.symlinkSync(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");
		const linkRes = await installTarballUpdate({
			packageRoot: linkDir,
			tarball: SPEC,
			latest: "2.0.0",
			beforeVersion: "1.48.0",
			npmAvailable: true,
			bunAvailable: true,
		});
		assert.equal(linkRes.ok, false);
		if (!linkRes.ok) assert.match(linkRes.error, /linked install/i);

		// 4. Unrelated directory (package.json name !== pi-freeflow)
		const otherDir = path.join(base, "other-pkg");
		fs.mkdirSync(otherDir, { recursive: true });
		fs.writeFileSync(path.join(otherDir, "package.json"), JSON.stringify({ name: "something-else", version: "1.0.0" }));
		const otherRes = await applyUnpackedTarballUpdate(SPEC, otherDir);
		assert.equal(otherRes.ok, false);
		if (!otherRes.ok) assert.match(otherRes.error, /not a pi-freeflow install/i);
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("verifyInstalledVersion and performAutoUpdate fail loudly without restarting when loaded tree stays old", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "ff-verify-"));
	const realFetch = globalThis.fetch;
	const prevPath = process.env["PATH"];
	try {
		const managedRoot = path.join(base, ".pi", "agent", "npm");
		const pkgRoot = path.join(managedRoot, "node_modules", "pi-freeflow");
		fs.mkdirSync(path.join(pkgRoot, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(pkgRoot, "extensions", "index.ts"), "export {};\n");
		fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: "pi-freeflow", version: "1.48.0" }));

		// Direct unit check on verifyInstalledVersion
		const mismatch = verifyInstalledVersion(pkgRoot, "1.49.0", "1.48.0", "npm i -g /tmp/x.tgz");
		assert.equal(mismatch.ok, false);
		if (!mismatch.ok) {
			assert.ok(mismatch.error.includes(pkgRoot));
			assert.ok(mismatch.error.includes("1.48.0"));
			assert.ok(mismatch.error.includes("1.49.0"));
		}

		// End-to-end performAutoUpdate: mock npm shim exits 0 without touching pkgRoot
		const shimDir = path.join(base, "bin");
		fs.mkdirSync(shimDir, { recursive: true });
		if (process.platform === "win32") {
			fs.writeFileSync(path.join(shimDir, "npm.cmd"), "@echo off\r\nexit /b 0\r\n");
		} else {
			fs.writeFileSync(path.join(shimDir, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		}
		process.env["PATH"] = shimDir + path.delimiter + (prevPath ?? "");
		globalThis.fetch = (async (input: unknown) => {
			const url = String(input);
			if (url.includes("/releases/latest")) {
				return { ok: true, url: "https://github.com/trefeon/pi-freeflow/releases/tag/v99.0.0" };
			}
			return { ok: true, arrayBuffer: async () => new Uint8Array([31, 139, 8, 0]).buffer };
		}) as unknown as typeof fetch;

		const killed: number[] = [];
		const progress: string[] = [];
		const auto = await performAutoUpdate((m) => progress.push(m), {
			packageRoot: pkgRoot,
			npmGlobalRoot: null,
			bunGlobalRoot: null,
			runStep: async () => 0, // exits 0, leaves pkgRoot at 1.48.0
			killPort: async (port) => { killed.push(port); },
		});
		assert.equal(auto.ok, false, "auto-update must fail when loaded tree stayed on 1.48.0");
		assert.ok(auto.error?.includes(pkgRoot), "error must report the untouched package root");
		assert.deepEqual(killed, [], "daemon must never restart when version verification fails");
		assert.equal(
			progress.some((m) => m.includes("auto-updated to")),
			false,
			"must never log success before verification passes",
		);
	} finally {
		globalThis.fetch = realFetch;
		if (prevPath === undefined) delete process.env["PATH"];
		else process.env["PATH"] = prevPath;
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("installTarballUpdate restores managed-root manifests after bun add so no deleted temp tarball path lingers", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "ff-bun-manifest-"));
	try {
		const managedRoot = path.join(base, ".omp", "plugins");
		const pkgRoot = path.join(managedRoot, "node_modules", "pi-freeflow");
		fs.mkdirSync(pkgRoot, { recursive: true });
		const originalManifest = JSON.stringify({ dependencies: { "pi-freeflow": "^1.48.0" } }, null, 2);
		fs.writeFileSync(path.join(managedRoot, "package.json"), originalManifest, "utf8");
		fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: "pi-freeflow", version: "1.48.0" }));

		const outcome = await installTarballUpdate({
			packageRoot: pkgRoot,
			tarball: SPEC,
			latest: "2.0.0",
			beforeVersion: "1.48.0",
			npmAvailable: false,
			bunAvailable: true,
			npmGlobalRoot: null,
			bunGlobalRoot: null,
			runStep: async (cmd, _args, stepOpts) => {
				assert.equal(cmd, "bun");
				assert.equal(stepOpts.cwd, managedRoot);
				// Simulate bun add rewriting package.json + creating bun.lock pointing at the temp tarball
				fs.writeFileSync(path.join(managedRoot, "package.json"), JSON.stringify({ dependencies: { "pi-freeflow": SPEC } }));
				fs.writeFileSync(path.join(managedRoot, "bun.lock"), "temp-tarball-lock");
				fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: "pi-freeflow", version: "2.0.0" }));
				return 0;
			},
		});
		assert.equal(outcome.ok, true);
		assert.equal(getLocalVersion(pkgRoot), "2.0.0");
		assert.equal(fs.readFileSync(path.join(managedRoot, "package.json"), "utf8"), originalManifest, "managed package.json must be restored");
		assert.equal(fs.existsSync(path.join(managedRoot, "bun.lock")), false, "newly created bun.lock must be removed");
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("applyUnpackedTarballUpdate rolls back package.json when dependency refresh fails", async () => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "ff-dep-rollback-"));
	try {
		const buildRoot = path.join(base, "build");
		const pkgSrc = path.join(buildRoot, "package");
		fs.mkdirSync(path.join(pkgSrc, "src"), { recursive: true });
		fs.writeFileSync(
			path.join(pkgSrc, "package.json"),
			JSON.stringify({ name: "pi-freeflow", version: "2.0.0", dependencies: { undici: "7.30.2" } }),
		);
		fs.writeFileSync(path.join(pkgSrc, "src", "index.ts"), "export const v = '2.0.0';\n");
		const tarball = path.join(buildRoot, "pi-freeflow-2.0.0.tgz");
		assert.equal(await runUpdateStep("tar", ["-czf", "pi-freeflow-2.0.0.tgz", "package"], { cwd: buildRoot, timeoutMs: 30_000 }), 0);

		const target = path.join(base, "unpacked");
		fs.mkdirSync(path.join(target, "src"), { recursive: true });
		fs.mkdirSync(path.join(target, "node_modules"), { recursive: true });
		fs.writeFileSync(
			path.join(target, "package.json"),
			JSON.stringify({ name: "pi-freeflow", version: "1.48.0", dependencies: { undici: "7.30.1" } }),
		);
		fs.writeFileSync(path.join(target, "src", "index.ts"), "export const v = '1.48.0';\n");

		const failed = await applyUnpackedTarballUpdate(tarball, target, {
			expectedVersion: "2.0.0",
			npmAvailable: true,
			bunAvailable: false,
			runStep: async (cmd, args, stepOpts) => {
				if (cmd === "tar") return runUpdateStep(cmd, args, stepOpts);
				return 1; // simulate npm install failure
			},
		});
		assert.equal(failed.ok, false);
		assert.equal(getLocalVersion(target), "1.48.0", "package.json must roll back so retry is not wedged");
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});
