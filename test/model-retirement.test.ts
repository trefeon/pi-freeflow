/**
 * Runtime auto-retirement: the live catalog must drop a model that answers a
 * model-level death verdict, keep it dropped across a restart, and revive it
 * when upstream lists it again — all without a code change or a release.
 *
 * Availability faults must never retire anything: a 429/402/503/timeout is an
 * observation about the network, not about the model.
 */
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
	getAliveCatalog,
	isDeadModelId,
	refreshCatalog,
	resolveActiveModelId,
	retireCatalogModel,
	retireDeadCatalogModel,
	setAliveCatalog,
} from "../src/catalog.ts";
import {
	CATALOG_CACHE_FILE,
	CATALOG_CACHE_LOCK_FILE,
	KILO_CATALOG_URL,
	RETIRED_MODELS_FILE,
} from "../src/config.ts";
import { ALL_MODELS, getModelUpstream } from "../src/models.ts";
import {
	_resetRetiredModelsForTest,
	classifyModelDeath,
	getRetiredModelIds,
	isRetiredModelId,
	retireModel,
	reviveModel,
} from "../src/retired-models.ts";

function resetCatalog(): void {
	setAliveCatalog(
		ALL_MODELS
			.filter((m) => !isRetiredModelId(m.id))
			.map((m) => ({ ...m, source: getModelUpstream(m.id) })),
	);
}

afterEach(() => {
	for (const id of getRetiredModelIds()) reviveModel(id);
	_resetRetiredModelsForTest();
	resetCatalog();
	fs.rmSync(RETIRED_MODELS_FILE, { force: true });
	fs.rmSync(CATALOG_CACHE_FILE, { force: true });
	fs.rmSync(CATALOG_CACHE_LOCK_FILE, { force: true });
});

// ── verdict classification (pure) ───────────────────────────────────────────

test("a model-level death verdict retires; an availability fault never does", () => {
	const dead = [
		[410, "Model longcat-2.5-free has been deprecated."],
		[400, "Upstream request failed: Model is unavailable."],
		[401, "Model mimo-v2.5-free is not supported"],
		[404, "The requested model does not exist"],
		[404, ""],
	] as const;
	for (const [status, body] of dead) {
		assert.equal(classifyModelDeath(status, body).dead, true, `${status} ${body} must retire`);
	}
	const alive = [
		[429, "Free usage limit reached"],
		[402, "Endpoint is unavailable"],
		[408, "request timeout"],
		[403, "FreeTierError: only be used from within OpenCode"],
		[500, "internal error"],
		[503, "Service Unavailable"],
		[404, '{"error":"Endpoint is unavailable"}'],
		[400, "feature 'reasoning_effort for this model' is not currently supported"],
		[400, "model does not support tools"],
		[0, "This operation was aborted"],
	] as const;
	for (const [status, body] of alive) {
		assert.equal(classifyModelDeath(status, body).dead, false, `${status} ${body} must not retire`);
	}
});

test("the recorded reason is bounded and whitespace-normalized", () => {
	const verdict = classifyModelDeath(410, `  Model   x-free\n has been deprecated ${"x".repeat(400)}`);
	assert.equal(verdict.dead, true);
	assert.ok((verdict.reason ?? "").length <= 201);
	assert.equal((verdict.reason ?? "").includes("\n"), false);
});

// ── persistent registry ─────────────────────────────────────────────────────

test("a retirement survives a fresh registry load and a revival clears it", () => {
	assert.equal(retireModel({ id: "beam-free", status: 410, reason: "deprecated" }), true);
	assert.equal(isRetiredModelId("beam-free"), true);
	assert.equal(retireModel({ id: "beam-free", status: 410, reason: "second verdict" }), false);

	// Simulate a process restart: the file, not memory, must carry the entry.
	_resetRetiredModelsForTest();
	assert.equal(isRetiredModelId("beam-free"), true);
	assert.equal(getRetiredModelIds().includes("beam-free"), true);
	const persisted = JSON.parse(fs.readFileSync(RETIRED_MODELS_FILE, "utf8")) as {
		version: number;
		models: Record<string, { status: number; reason: string }>;
	};
	assert.equal(persisted.version, 1);
	assert.equal(persisted.models["beam-free"]?.status, 410);
	assert.equal(persisted.models["beam-free"]?.reason, "deprecated", "the first verdict is kept");

	assert.equal(reviveModel("beam-free"), true);
	_resetRetiredModelsForTest();
	assert.equal(isRetiredModelId("beam-free"), false);
});

// ── active-catalog integration ──────────────────────────────────────────────

test("a death verdict drops the model from the active catalog and the picker", () => {
	resetCatalog();
	assert.notEqual(resolveActiveModelId("big-pickle"), null);
	assert.equal(retireDeadCatalogModel(410, "big-pickle", "Model big-pickle has been deprecated"), true);
	assert.equal(getAliveCatalog().some((m) => m.id === "big-pickle"), false);
	assert.equal(resolveActiveModelId("big-pickle"), null);
	assert.equal(isDeadModelId("big-pickle"), true);
});

test("availability faults and unknown ids never change the catalog", () => {
	resetCatalog();
	const before = getAliveCatalog().length;
	for (const status of [402, 403, 408, 429, 500, 503, 0]) {
		assert.equal(retireDeadCatalogModel(status, "big-pickle", "Endpoint is unavailable"), false);
	}
	assert.equal(retireDeadCatalogModel(410, "not-a-catalog-model", "deprecated"), false);
	assert.equal(getAliveCatalog().length, before);
	assert.equal(retireCatalogModel("not-a-catalog-model", { status: 410, reason: "x" }), false);
});

// ── listing-driven revival ──────────────────────────────────────────────────

test("a retired id that upstream lists again is revived by the next refresh", async (t) => {
	resetCatalog();
	assert.equal(retireDeadCatalogModel(410, "big-pickle", "Model big-pickle has been deprecated"), true);
	assert.equal(getAliveCatalog().some((m) => m.id === "big-pickle"), false);

	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url === KILO_CATALOG_URL) {
			return new Response(JSON.stringify({ data: [] }), { status: 200 });
		}
		return new Response(
			JSON.stringify({
				data: [
					{
						id: "big-pickle",
						recommended_api: "chat-completions",
						modalities: { input: ["text"], output: ["text"] },
						limit: { context: 200_000, output: 32_000 },
					},
				],
			}),
			{ status: 200 },
		);
	});

	const refreshed = await refreshCatalog(true);
	assert.equal(refreshed.some((m) => m.id === "big-pickle"), true, "listing presence revives the id");
	assert.equal(isRetiredModelId("big-pickle"), false);
});

test("a refresh that still omits the retired id keeps it retired", async (t) => {
	resetCatalog();
	assert.equal(retireDeadCatalogModel(410, "big-pickle", "deprecated"), true);

	t.mock.method(globalThis, "fetch", async () =>
		new Response(JSON.stringify({ data: [] }), { status: 200 }));

	const refreshed = await refreshCatalog(true);
	assert.equal(refreshed.some((m) => m.id === "big-pickle"), false);
	assert.equal(isRetiredModelId("big-pickle"), true);
});
