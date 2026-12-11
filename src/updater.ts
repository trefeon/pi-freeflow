/**
 * Target-aware updater for `/freeflow update` and background auto-update.
 *
 * Installs the GitHub release tarball into the tree the host actually loaded
 * instead of assuming a global npm/bun prefix:
 * - Global npm or bun prefix -> `npm i -g <tarball>` or `bun add -g <tarball>`
 * - Host-managed npm/plugin root (`<root>/node_modules/pi-freeflow`, e.g.
 *   `~/.pi/agent/npm` or `~/.omp/plugins`) -> `npm install --prefix <root>
 *   --no-save --legacy-peer-deps <tarball>` (or `bun add <tarball>` in `<root>`)
 * - Plain unpacked release directory (e.g. `pi install ./package`) -> staged
 *   tarball unpack into that directory, preserving `node_modules`
 * - Symlinked install (`omp plugin link`) or `.git` checkout -> skipped safely
 *
 * After every install step, `getLocalVersion(packageRoot)` is re-read from
 * disk. If the loaded tree did not move to the new version, the updater fails
 * loudly, reports what was written vs. what is still loaded, and skips the
 * daemon restart.
 *
 * Every install runs through the asynchronous step runner in update-core.ts:
 * auto-update is triggered from extension activation, so a blocking spawnSync
 * install would freeze the host TUI.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { renameWithRetry } from "./atomic-write.ts";
import { getClientPort, readPackageJsonObject } from "./client.ts";
import {
 RELEASES_PAGE_URL,
 compareVersions,
 downloadReleaseTarball,
 fetchLatestVersion,
 getLocalVersion,
 isGitCheckout,
 isLinkedPackageRoot,
 removeReleaseTarball,
 resolveInstalledPackageRoot,
 runUpdateStep,
 type UpdateStepOptions,
} from "./update-core.ts";
import { PORT } from "./config.ts";

const PACKAGE_NAME = "pi-freeflow";

interface GlobalUpdatePlan {
 /** Binary to run. */
 cmd: string;
 /** Arguments to run it with. */
 args: string[];
 /** Exact command the user can run by hand if the automated step fails. */
 manual: string;
}

export type UpdatePlan =
 | {
   kind: "global";
   cmd: string;
   args: string[];
   cwd?: string;
   targetRoot: string;
   manual: string;
  }
 | {
   kind: "managed-npm";
   cmd: string;
   args: string[];
   cwd: string;
   targetRoot: string;
   manual: string;
  }
 | {
   kind: "unpacked";
   targetRoot: string;
   tarball: string;
   manual: string;
  };

const npmManual = (spec: string): string => `npm i -g ${spec}`;
const bunManual = (spec: string): string => `bun add -g ${spec}`;

/**
 * Pick the global update step. npm wins when present; bun covers machines
 * where npm is missing. Returns null when neither manager is on PATH, in
 * which case the caller keeps the previous manual-install hint.
 *
 * `spec` is the local release tarball path: installs read the GitHub release
 * asset, never the npm registry.
 */
export function selectGlobalUpdatePlan(opts: {
 npmAvailable: boolean;
 bunAvailable: boolean;
 spec: string;
}): GlobalUpdatePlan | null {
 if (opts.npmAvailable)
  return { cmd: "npm", args: ["i", "-g", opts.spec], manual: npmManual(opts.spec) };
 if (opts.bunAvailable)
  return { cmd: "bun", args: ["add", "-g", opts.spec], manual: bunManual(opts.spec) };
 return null;
}

function normalizePathForCompare(p: string): string {
 let resolved = path.resolve(p);
 try {
  resolved = realpathSync(resolved);
 } catch {
  // Path may not exist yet in unit tests; lexical resolve is sufficient.
 }
 const stripped = resolved.replace(/[\\/]+$/, "");
 return process.platform === "win32" ? stripped.toLowerCase() : stripped;
}

function isExactGlobalPackage(candidate: string, globalNodeModules: string): boolean {
 const normGlobal = normalizePathForCompare(globalNodeModules);
 if (!normGlobal) return false;
 return normalizePathForCompare(candidate) === normalizePathForCompare(path.join(globalNodeModules, PACKAGE_NAME));
}

/**
 * Default global `node_modules` directory used by Bun (`~/.bun/install/global/node_modules`
 * or `$BUN_INSTALL/install/global/node_modules`).
 */
export function resolveBunGlobalRoot(
 env: NodeJS.ProcessEnv = process.env,
 homedir: string = os.homedir(),
): string {
 const base = typeof env.BUN_INSTALL === "string" && env.BUN_INSTALL.trim().length > 0
  ? env.BUN_INSTALL.trim()
  : path.join(homedir, ".bun");
 return path.join(base, "install", "global", "node_modules");
}

/**
 * Probe `npm root -g` asynchronously (bounded timeout, never throws).
 * Returns the trimmed global `node_modules` path, or null on failure.
 */
export function probeNpmGlobalRoot(timeoutMs = 5_000): Promise<string | null> {
 return new Promise<string | null>((resolve) => {
  let settled = false;
  const finish = (val: string | null): void => {
   if (settled) return;
   settled = true;
   clearTimeout(timer);
   resolve(val);
  };
  let child: ChildProcess | undefined;
  const timer = setTimeout(() => {
   try { child?.kill(); } catch { }
   finish(null);
  }, timeoutMs);
  timer.unref?.();
  try {
   child =
    process.platform === "win32"
     ? spawn("npm root -g", { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, shell: true })
     : spawn("npm", ["root", "-g"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
   let stdout = "";
   child.stdout?.on("data", (chunk: Buffer) => {
    if (stdout.length < 4096) stdout += chunk.toString("utf8");
   });
   child.on("error", () => finish(null));
   child.on("close", (code: number | null) => {
    const trimmed = stdout.trim();
    finish(code === 0 && trimmed.length > 0 ? trimmed : null);
   });
  } catch {
   finish(null);
  }
 });
}

/**
 * Choose the update strategy for the tree the host actually loaded.
 *
 * 1. Package root inside the global npm or bun prefix -> global install.
 * 2. Package root at `<managedRoot>/node_modules/pi-freeflow` (e.g.
 *    `~/.pi/agent/npm/node_modules/pi-freeflow` or
 *    `~/.omp/plugins/node_modules/pi-freeflow`) -> install into `<managedRoot>`.
 * 3. Any other non-linked, non-git package root (e.g. `pi install ./package`) ->
 *    unpack the release tarball directly into that directory.
 */
export function selectUpdatePlan(opts: {
 packageRoot: string;
 spec: string;
 npmAvailable: boolean;
 bunAvailable: boolean;
 npmGlobalRoot?: string | null;
 bunGlobalRoot?: string | null;
}): UpdatePlan | null {
 const resolvedRoot = path.resolve(opts.packageRoot);
 if (opts.npmGlobalRoot && isExactGlobalPackage(resolvedRoot, opts.npmGlobalRoot) && opts.npmAvailable) {
  return {
   kind: "global",
   cmd: "npm",
   args: ["i", "-g", opts.spec],
   targetRoot: resolvedRoot,
   manual: npmManual(opts.spec),
  };
 }
 if (opts.bunGlobalRoot && isExactGlobalPackage(resolvedRoot, opts.bunGlobalRoot) && opts.bunAvailable) {
  return {
   kind: "global",
   cmd: "bun",
   args: ["add", "-g", opts.spec],
   targetRoot: resolvedRoot,
   manual: bunManual(opts.spec),
  };
 }

 const parentDir = path.dirname(resolvedRoot);
 const isManagedNodeModules =
  path.basename(parentDir).toLowerCase() === "node_modules" &&
  path.basename(resolvedRoot).toLowerCase() === PACKAGE_NAME;
 if (isManagedNodeModules) {
  const managedRoot = path.dirname(parentDir);
  if (opts.npmAvailable) {
   return {
    kind: "managed-npm",
    cmd: "npm",
    args: [
     "install",
     "--prefix",
     managedRoot,
     "--no-save",
     "--legacy-peer-deps",
     "--no-audit",
     "--no-fund",
     opts.spec,
    ],
    cwd: managedRoot,
    targetRoot: resolvedRoot,
    manual: `npm install --prefix "${managedRoot}" --no-save --legacy-peer-deps "${opts.spec}"`,
   };
  }
  if (opts.bunAvailable) {
   return {
    kind: "managed-npm",
    cmd: "bun",
    args: ["add", opts.spec],
    cwd: managedRoot,
    targetRoot: resolvedRoot,
    manual: `cd "${managedRoot}" && bun add "${opts.spec}"`,
   };
  }
  return null;
 }

 return {
  kind: "unpacked",
  targetRoot: resolvedRoot,
  tarball: opts.spec,
  manual: `tar -xzf "${opts.spec}" --strip-components=1 -C "${resolvedRoot}"`,
 };
}

/**
 * True when `cmd --version` runs cleanly, i.e. the binary resolves from PATH.
 * Uses a shell on Windows so *.cmd shims resolve the same way they do for
 * the real update spawn; direct exec elsewhere. Bounded at 10s per probe: the
 * install steps (the long part) are asynchronous.
 */
export function isCommandAvailable(cmd: string): boolean {
 if (!/^[A-Za-z0-9_.-]+$/.test(cmd)) return false;
 try {
  // Single-string form under a Windows shell: avoids the args+shell
  // concat warning and resolves *.cmd shims like the update spawn does.
  const res =
   process.platform === "win32"
    ? spawnSync(cmd + " --version", { stdio: "ignore", timeout: 10_000, windowsHide: true, shell: true })
    : spawnSync(cmd, ["--version"], { stdio: "ignore", timeout: 10_000, windowsHide: true });
  return res.error === undefined && res.status === 0;
 } catch {
  return false;
 }
}

const PROBE_TIMEOUT_MS = 10_000;

/**
 * Non-blocking variant of isCommandAvailable for the background auto-update:
 * probes run concurrently on the event loop instead of blocking it in sequence.
 */
export function probeCommandsAvailable(cmds: string[]): Promise<boolean[]> {
 return Promise.all(
  cmds.map(
   (cmd) =>
    new Promise<boolean>((resolve) => {
     if (!/^[A-Za-z0-9_.-]+$/.test(cmd)) {
      resolve(false);
      return;
     }
     let child: ChildProcess | undefined;
     const timer = setTimeout(() => {
      try { child?.kill(); } catch { }
      resolve(false);
     }, PROBE_TIMEOUT_MS);
     timer.unref?.();
     try {
      child =
       process.platform === "win32"
        ? spawn(`${cmd} --version`, { stdio: "ignore", windowsHide: true, shell: true })
        : spawn(cmd, ["--version"], { stdio: "ignore", windowsHide: true });
      child.on("error", () => {
       clearTimeout(timer);
       resolve(false);
      });
      child.on("close", (code: number | null) => {
       clearTimeout(timer);
       resolve(code === 0);
      });
     } catch {
      clearTimeout(timer);
      resolve(false);
     }
    }),
  ),
 );
}

function assertSafeExtractedTree(dir: string): void {
 for (const entry of readdirSync(dir)) {
  if (entry === ".git") {
   throw new Error("release tarball contains a .git entry — refusing to unpack");
  }
  const full = path.join(dir, entry);
  const stat = lstatSync(full);
  if (stat.isSymbolicLink()) {
   throw new Error(`release tarball contains a symlink (${entry}) — refusing to unpack`);
  }
  if (stat.isDirectory()) assertSafeExtractedTree(full);
 }
}

function replaceDirectoryAtomically(srcDir: string, destDir: string): void {
 const parent = path.dirname(destDir);
 const base = path.basename(destDir);
 const stamp = `${process.pid}-${Date.now()}`;
 const staged = path.join(parent, `.${base}.pff-new-${stamp}`);
 const backup = path.join(parent, `.${base}.pff-old-${stamp}`);
 rmSync(staged, { recursive: true, force: true });
 rmSync(backup, { recursive: true, force: true });
 cpSync(srcDir, staged, { recursive: true });
 const hadDest = existsSync(destDir);
 try {
  if (hadDest) renameWithRetry(destDir, backup);
  renameWithRetry(staged, destDir);
 } catch (err) {
  rmSync(staged, { recursive: true, force: true });
  if (hadDest && existsSync(backup) && !existsSync(destDir)) {
   try { renameWithRetry(backup, destDir); } catch { }
  }
  throw err;
 }
 if (hadDest) rmSync(backup, { recursive: true, force: true });
}

export type StepRunner = (
 cmd: string,
 args: string[],
 opts: UpdateStepOptions,
) => Promise<number>;

/**
 * Unpack a verified release tarball in place over a plain unpacked install
 * (e.g. `pi install ./package`). Never touches symlinks, `.git` checkouts, or
 * non-`pi-freeflow` directories, and preserves `node_modules` (refreshing prod
 * dependencies only when `dependencies` changed and `node_modules` exists).
 */
export async function applyUnpackedTarballUpdate(
 tarball: string,
 targetRoot: string,
 opts: {
  expectedVersion?: string;
  npmAvailable?: boolean;
  bunAvailable?: boolean;
  runStep?: StepRunner;
  onProgress?: (message: string) => void;
 } = {},
): Promise<{ ok: true; version: string } | { ok: false; error: string }> {
 const resolvedTarget = path.resolve(targetRoot);
 if (isLinkedPackageRoot(resolvedTarget)) {
  return { ok: false, error: `Refusing to unpack over linked install at ${resolvedTarget}` };
 }
 if (isGitCheckout(resolvedTarget)) {
  return { ok: false, error: `Refusing to unpack over git checkout at ${resolvedTarget}` };
 }
 const existingPkg = readPackageJsonObject(resolvedTarget);
 if (!existingPkg || existingPkg.name !== PACKAGE_NAME) {
  return {
   ok: false,
   error: `Target directory ${resolvedTarget} is not a ${PACKAGE_NAME} install — refusing to overwrite`,
  };
 }

 const runStep = opts.runStep ?? runUpdateStep;
 const staging = mkdtempSync(path.join(os.tmpdir(), "pi-freeflow-unpack-"));
 try {
  // Copy the tarball into the staging directory and pass a relative name to
  // `tar`: GNU tar on Windows treats drive-letter paths ("C:\...") as remote hosts.
  const stagedTarball = path.join(staging, "release.tgz");
  cpSync(tarball, stagedTarball);
  let tarTail = "";
  const tarCode = await runStep("tar", ["-xzf", "release.tgz"], {
   cwd: staging,
   timeoutMs: 60_000,
   onOutput: (line) => {
    const joined = tarTail ? `${tarTail}\n${line}` : line;
    tarTail = joined.length > 800 ? joined.slice(-800) : joined;
   },
   onWarning: (msg) => opts.onProgress?.(msg),
  });
  if (tarCode !== 0) {
   return {
    ok: false,
    error: `failed to extract release tarball (tar exit ${tarCode})${tarTail.trim() ? `: ${tarTail.trim()}` : ""}`,
   };
  }

  const extractedPkgDir = path.join(staging, "package");
  if (!existsSync(extractedPkgDir)) {
   return { ok: false, error: "release tarball did not contain a package/ root directory" };
  }
  assertSafeExtractedTree(extractedPkgDir);
  const newPkg = readPackageJsonObject(extractedPkgDir);
  const newVersion = typeof newPkg?.version === "string" ? newPkg.version.trim() : "";
  if (!newPkg || newPkg.name !== PACKAGE_NAME || !newVersion) {
   return { ok: false, error: "release tarball package.json is invalid or missing version" };
  }
  if (opts.expectedVersion && compareVersions(newVersion, opts.expectedVersion) < 0) {
   return {
    ok: false,
    error: `release tarball contains v${newVersion}, older than expected v${opts.expectedVersion}`,
   };
  }

  const oldDeps = JSON.stringify(existingPkg.dependencies ?? {});
  const newDeps = JSON.stringify(newPkg.dependencies ?? {});
  const targetPkgPath = path.join(resolvedTarget, "package.json");
  const existingPkgBytes = readFileSync(targetPkgPath);
  const writeTargetPkg = (bytes: Buffer): void => {
   const tmpPkg = path.join(resolvedTarget, `.package.json.pff-tmp-${process.pid}-${Date.now()}`);
   try {
    writeFileSync(tmpPkg, bytes);
    renameWithRetry(tmpPkg, targetPkgPath);
   } catch {
    rmSync(tmpPkg, { force: true });
    writeFileSync(targetPkgPath, bytes);
   }
  };

  const entries = readdirSync(extractedPkgDir);
  // Write all code/docs entries before package.json so getLocalVersion only
  // advances once the new files are in place.
  for (const entry of entries) {
   if (entry === "package.json" || entry === "node_modules" || entry === ".git") continue;
   const srcPath = path.join(extractedPkgDir, entry);
   const destPath = path.join(resolvedTarget, entry);
   const stat = lstatSync(srcPath);
   if (stat.isDirectory()) {
    replaceDirectoryAtomically(srcPath, destPath);
   } else {
    cpSync(srcPath, destPath);
   }
  }
  const pkgBytes = readFileSync(path.join(extractedPkgDir, "package.json"));
  writeTargetPkg(pkgBytes);

  if (oldDeps !== newDeps && existsSync(path.join(resolvedTarget, "node_modules"))) {
   if (opts.npmAvailable) {
    opts.onProgress?.(`Refreshing dependencies in ${resolvedTarget}…`);
    let depTail = "";
    const depCode = await runStep(
     "npm",
     ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"],
     {
      cwd: resolvedTarget,
      timeoutMs: 120_000,
      onOutput: (line) => {
       const joined = depTail ? `${depTail}\n${line}` : line;
       depTail = joined.length > 800 ? joined.slice(-800) : joined;
      },
      onWarning: (msg) => opts.onProgress?.(msg),
     },
    );
    if (depCode !== 0) {
     writeTargetPkg(existingPkgBytes);
     return {
      ok: false,
      error: `unpacked v${newVersion} into ${resolvedTarget}, but dependency refresh failed (npm exit ${depCode})${depTail.trim() ? `: ${depTail.trim()}` : ""}`,
     };
    }
   } else if (opts.bunAvailable) {
    opts.onProgress?.(`Refreshing dependencies in ${resolvedTarget}…`);
    let depTail = "";
    const depCode = await runStep("bun", ["install", "--production"], {
     cwd: resolvedTarget,
     timeoutMs: 120_000,
     onOutput: (line) => {
      const joined = depTail ? `${depTail}\n${line}` : line;
      depTail = joined.length > 800 ? joined.slice(-800) : joined;
     },
     onWarning: (msg) => opts.onProgress?.(msg),
    });
    if (depCode !== 0) {
     writeTargetPkg(existingPkgBytes);
     return {
      ok: false,
      error: `unpacked v${newVersion} into ${resolvedTarget}, but dependency refresh failed (bun exit ${depCode})${depTail.trim() ? `: ${depTail.trim()}` : ""}`,
     };
    }
   } else {
    writeTargetPkg(existingPkgBytes);
    return {
     ok: false,
     error: `dependencies changed in v${newVersion}, but neither npm nor bun is available to refresh ${resolvedTarget}/node_modules`,
    };
   }
  }

  return { ok: true, version: newVersion };
 } catch (e) {
  return { ok: false, error: `unpack failed for ${resolvedTarget}: ${(e as Error).message}` };
 } finally {
  rmSync(staging, { recursive: true, force: true });
 }
}

/**
 * Re-read `package.json` from the loaded package root after an install step
 * and confirm it actually moved to `targetVersion`. Prevents silent split
 * installs where another prefix changed while the loaded copy stayed old.
 */
export function verifyInstalledVersion(
 packageRoot: string,
 targetVersion: string,
 beforeVersion: string | null,
 writtenDescription: string,
): { ok: true; version: string } | { ok: false; error: string } {
 const after = getLocalVersion(packageRoot);
 const reachedTarget = after !== null && compareVersions(after, targetVersion) >= 0;
 const movedForward =
  beforeVersion === null ||
  compareVersions(targetVersion, beforeVersion) <= 0 ||
  (after !== null && compareVersions(after, beforeVersion) > 0);
 if (reachedTarget && movedForward) {
  return { ok: true, version: after };
 }
 return {
  ok: false,
  error: `update wrote via ${writtenDescription}, but loaded install at ${packageRoot} is still v${after ?? "unknown"} (expected v${targetVersion}) — skipping daemon restart`,
 };
}

/**
 * Shared update execution pipeline used by both `performAutoUpdate` and
 * `/freeflow update`: selects the plan for the loaded `packageRoot`, runs it,
 * and verifies that `packageRoot/package.json` actually moved to `latest`.
 */
export async function installTarballUpdate(opts: {
 packageRoot: string;
 tarball: string;
 latest: string;
 beforeVersion: string | null;
 npmAvailable: boolean;
 bunAvailable: boolean;
 npmGlobalRoot?: string | null;
 bunGlobalRoot?: string | null;
 runStep?: StepRunner;
 onProgress?: (message: string) => void;
}): Promise<{ ok: true; version: string; plan: UpdatePlan } | { ok: false; error: string; plan: UpdatePlan | null }> {
 const resolvedRoot = path.resolve(opts.packageRoot);
 if (isLinkedPackageRoot(resolvedRoot)) {
  return {
   ok: false,
   plan: null,
   error: "Linked install detected — restart your host app to pick up changes (no update needed).",
  };
 }
 if (isGitCheckout(resolvedRoot)) {
  return {
   ok: false,
   plan: null,
   error: `Git checkout detected at ${resolvedRoot} — update with git pull instead.`,
  };
 }

 const plan = selectUpdatePlan({
  packageRoot: resolvedRoot,
  spec: opts.tarball,
  npmAvailable: opts.npmAvailable,
  bunAvailable: opts.bunAvailable,
  npmGlobalRoot: opts.npmGlobalRoot,
  bunGlobalRoot: opts.bunGlobalRoot,
 });
 if (plan === null) {
  return {
   ok: false,
   plan: null,
   error: `no package manager found (npm, bun) to update ${resolvedRoot} — install ${opts.tarball} by hand or see ${RELEASES_PAGE_URL}`,
  };
 }

 const runStep = opts.runStep ?? runUpdateStep;

 if (plan.kind === "unpacked") {
  opts.onProgress?.(`Unpacking v${opts.latest} into ${plan.targetRoot}…`);
  const unpacked = await applyUnpackedTarballUpdate(plan.tarball, plan.targetRoot, {
   expectedVersion: opts.latest,
   npmAvailable: opts.npmAvailable,
   bunAvailable: opts.bunAvailable,
   runStep,
   onProgress: opts.onProgress,
  });
  if (!unpacked.ok) {
   return { ok: false, plan, error: unpacked.error };
  }
  const verified = verifyInstalledVersion(resolvedRoot, opts.latest, opts.beforeVersion, plan.targetRoot);
  if (!verified.ok) return { ok: false, plan, error: verified.error };
  return { ok: true, version: verified.version, plan };
 }

 // `bun add <temp.tgz>` rewrites package.json and bun.lock with the temp
 // tarball path, which breaks later installs once the temp file is deleted.
 // Snapshot and restore those manifests around the run so only node_modules
 // advances (matching npm's `--no-save`).
 const bunManifestBackup =
  plan.kind === "managed-npm" && plan.cmd === "bun"
   ? ["package.json", "bun.lock", "bun.lockb"].map((name) => {
      const filePath = path.join(plan.cwd, name);
      const existed = existsSync(filePath);
      return { filePath, existed, bytes: existed ? readFileSync(filePath) : null };
     })
   : null;

 opts.onProgress?.(`Running ${plan.manual}…`);
 let tail = "";
 let code = 1;
 try {
  code = await runStep(plan.cmd, plan.args, {
   cwd: plan.cwd,
   timeoutMs: 120_000,
   onOutput: (line) => {
    const joined = tail ? `${tail}\n${line}` : line;
    tail = joined.length > 800 ? joined.slice(-800) : joined;
   },
   onWarning: (message) => opts.onProgress?.(message),
  });
 } finally {
  if (bunManifestBackup) {
   for (const snap of bunManifestBackup) {
    try {
     if (snap.existed && snap.bytes !== null) writeFileSync(snap.filePath, snap.bytes);
     else rmSync(snap.filePath, { force: true });
    } catch { }
   }
  }
 }
 if (code !== 0) {
  return {
   ok: false,
   plan,
   error: `update command failed (exit code ${code}) — ${plan.manual}${tail.trim() ? `: ${tail.trim()}` : ""}`,
  };
 }

 const verified = verifyInstalledVersion(resolvedRoot, opts.latest, opts.beforeVersion, plan.manual);
 if (!verified.ok) return { ok: false, plan, error: verified.error };
 return { ok: true, version: verified.version, plan };
}

/**
 * Automatically perform an update to the latest published version and
 * restart the local proxy daemon.
 *
 * Never blocks the event loop: each install is awaited asynchronously, and
 * only the last few lines of its output are kept for a failure message —
 * a background update must not stream installer noise into the host TUI.
 */
export async function performAutoUpdate(
 onProgress?: (message: string) => void,
 opts: {
  packageRoot?: string;
  npmGlobalRoot?: string | null;
  bunGlobalRoot?: string | null;
  runStep?: StepRunner;
  killPort?: (port: number) => Promise<unknown>;
 } = {},
): Promise<{ ok: boolean; version?: string; error?: string }> {
 const packageRoot = path.resolve(opts.packageRoot ?? resolveInstalledPackageRoot());
 if (isLinkedPackageRoot(packageRoot)) {
  return {
   ok: false,
   error: "Linked install detected — restart your host app to pick up changes (no update needed).",
  };
 }
 if (isGitCheckout(packageRoot)) {
  return {
   ok: false,
   error: `Git checkout detected at ${packageRoot} — update with git pull instead.`,
  };
 }

 const latest = await fetchLatestVersion();
 if (!latest) return { ok: false, error: "could not fetch latest version" };
 const local = getLocalVersion(packageRoot);
 if (local !== null && compareVersions(latest, local) <= 0) {
  return { ok: true, version: local };
 }
 onProgress?.(
  local === null
   ? `Auto-updating pi-freeflow to v${latest} (local version unreadable)…`
   : `Auto-updating pi-freeflow: v${local} → v${latest}…`,
 );

 // The release tarball is downloaded first: npm 12 refuses remote and git
 // specifiers by default, so only a local file installs everywhere.
 const tarball = await downloadReleaseTarball(latest);
 if (tarball === null) {
  return {
   ok: false,
   error: `could not download the v${latest} release tarball — see ${RELEASES_PAGE_URL}`,
  };
 }

 // Probe concurrently and off the event loop: two sequential 10s spawnSync
 // probes would stall activation for the better part of a minute.
 const [npmAvailable, bunAvailable] = await probeCommandsAvailable(["npm", "bun"]);
 const npmGlobalRoot =
  opts.npmGlobalRoot !== undefined
   ? opts.npmGlobalRoot
   : npmAvailable
    ? await probeNpmGlobalRoot()
    : null;
 const bunGlobalRoot =
  opts.bunGlobalRoot !== undefined
   ? opts.bunGlobalRoot
   : bunAvailable
    ? resolveBunGlobalRoot()
    : null;

 const result = await installTarballUpdate({
  packageRoot,
  tarball,
  latest,
  beforeVersion: local,
  npmAvailable,
  bunAvailable,
  npmGlobalRoot,
  bunGlobalRoot,
  runStep: opts.runStep,
  onProgress,
 });
 if (!result.ok) {
  return { ok: false, error: result.error };
 }
 await removeReleaseTarball(tarball);

 onProgress?.(`pi-freeflow auto-updated to v${result.version} — restarting proxy daemon…`);
 // Restart the proxy that is actually attached: a walked port (base busy)
 // must not leave the live daemon serving the old build.
 const port = getClientPort() || PORT;
 if (opts.killPort) {
  await opts.killPort(port);
 } else {
  // Lazy edge: proxy.ts is the heavy serving sibling and the updater only
  // needs its port killer after a successful install.
  const { killPortHolder } = await import("./proxy.ts");
  await killPortHolder(port);
 }
 return { ok: true, version: result.version };
}
