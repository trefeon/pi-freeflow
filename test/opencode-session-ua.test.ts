import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { rmSync } from "node:fs";
import {
 OPENCODE_VERSION_CACHE_ENV,
 OPENCODE_VERSION_FALLBACK,
 buildOpenCodeUserAgent,
 getLiveOpenCodeVersion,
 getOpenCodeUserAgent,
 probeInstalledOpenCodeVersion,
 refreshOpenCodeUserAgent,
	stableOpenCodeSessionId,
	_resetLiveOpenCodeVersionForTest,
	_resetStableSessionCacheForTest,
	_stableSessionCacheSizeForTest,
	_stableSessionHasKeyForTest,
} from "../src/config.ts";

const SES_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

test("getLiveOpenCodeVersion returns fallback without network", () => {
 _resetLiveOpenCodeVersionForTest();
 // Hermetic: prime the binary memo with a miss so no real PATH spawn runs
 // (this box has opencode v2.2.0 installed; CI has none).
 probeInstalledOpenCodeVersion({ spawnImpl: () => ({ status: 1 }) });
 assert.equal(getLiveOpenCodeVersion(), OPENCODE_VERSION_FALLBACK);
});

test("buildOpenCodeUserAgent emits v2 4-token shape for 2.x and legacy v1 shape for 1.x", () => {
	assert.equal(
		buildOpenCodeUserAgent("1.19.0"),
		"opencode/1.19.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.4.4",
	);
	assert.equal(
		buildOpenCodeUserAgent("2.5.1"),
		"opencode/latest/2.5.1/cli",
	);
	assert.equal(
		getOpenCodeUserAgent(),
		`opencode/latest/${OPENCODE_VERSION_FALLBACK}/cli`,
		"single getter serves the v2 4-token shape off the fallback",
	);
});

test("stableOpenCodeSessionId passes valid ses_* through verbatim", () => {
	_resetStableSessionCacheForTest();
	const valid = "ses_abcdef012345AbCDeF01234X9z";
	assert.match(valid, SES_RE);
	assert.equal(stableOpenCodeSessionId(valid), valid);
});

test("stableOpenCodeSessionId is deterministic across now values and well-formed", () => {
	_resetStableSessionCacheForTest();
	const a = stableOpenCodeSessionId("conv-1", 1000);
	const b = stableOpenCodeSessionId("conv-1", 999999999);
	assert.equal(a, b);
	assert.match(a, SES_RE);
	const c = stableOpenCodeSessionId("conv-2");
	assert.match(c, SES_RE);
	assert.notEqual(a, c);
});

test("stableOpenCodeSessionId encodes the real descending timestamp from now (not a hash)", () => {
	_resetStableSessionCacheForTest();
	const ts = Date.UTC(2026, 11, 11, 12, 0, 0);
	const id = stableOpenCodeSessionId("550e8400-e29b-41d4-a716-446655440000", ts);
	assert.match(id, SES_RE);
	const encoded = BigInt(`0x${id.slice(4, 16)}`);
	const mask = (1n << 48n) - 1n;
	const decoded = (~encoded) & mask;
	const expectedBase = (BigInt(ts) * 0x1000n) & mask;
	const counter = decoded - expectedBase;
	assert.ok(
		counter >= 1n && counter <= 0xfffn,
		`embedded descending timestamp must match ts=${ts} with a small counter, got counter=${counter}`,
	);
});

test("stableOpenCodeSessionId empty key allocates a fresh valid id", () => {
	_resetStableSessionCacheForTest();
	const a = stableOpenCodeSessionId("");
	assert.match(a, SES_RE);
});

test("stableOpenCodeSessionId LRU evicts oldest past cap", () => {
	_resetStableSessionCacheForTest();
	const first = "evict-key-0";
	stableOpenCodeSessionId(first);
	for (let i = 1; i <= 1000; i++) stableOpenCodeSessionId(`evict-key-${i}`);
	assert.equal(_stableSessionCacheSizeForTest(), 1000);
	assert.equal(_stableSessionHasKeyForTest(first), false);
});

test("refresh populates the live version behind the single full-shape UA", async () => {
	const cacheEnv = OPENCODE_VERSION_CACHE_ENV;
	const prevCache = process.env[cacheEnv];
	const tmpCache = path.join(os.tmpdir(), `pff-v2-version-test-${process.pid}.json`);
	process.env[cacheEnv] = tmpCache;
	try {
		_resetLiveOpenCodeVersionForTest();
		const fetch2x = (async () => ({
			ok: true,
			json: async () => ({ version: "2.0.99" }),
		})) as unknown as typeof fetch;
		assert.equal(await refreshOpenCodeUserAgent(fetch2x), "opencode/latest/2.0.99/cli");
		assert.equal(getLiveOpenCodeVersion(), "2.0.99");

		const fetch1x = (async () => ({
			ok: true,
			json: async () => ({ version: "1.99.0" }),
		})) as unknown as typeof fetch;
		assert.equal(await refreshOpenCodeUserAgent(fetch1x), "opencode/1.99.0 ai-sdk/provider-utils/4.0.23 runtime/bun/1.4.4");
		assert.equal(getLiveOpenCodeVersion(), "1.99.0");
	} finally {
		_resetLiveOpenCodeVersionForTest();
		if (prevCache === undefined) delete process.env[cacheEnv];
		else process.env[cacheEnv] = prevCache;
		try { rmSync(tmpCache, { force: true }); } catch { }
	}
});
