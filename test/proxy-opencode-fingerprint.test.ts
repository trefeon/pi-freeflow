import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startProxy } from "../src/proxy.ts";
import { authHeaders } from "./_auth.ts";
import { FULL11_TOOL_NAMES } from "../src/tool-translation.ts";
import { toolNameOf } from "../src/opencode-fingerprint.ts";
import { _resetUpstreamHealthForTest } from "../src/upstream-health.ts";
import { _resetFreeTierHintForTest } from "../src/upstream-health.ts";

/** Test-only loopback port for the proxy under test. */
const TEST_PORT = 29195;

test("proxy: OpenCode chat request without tools receives injected fingerprint and converts SSE to JSON", async () => {
	_resetUpstreamHealthForTest();
	_resetFreeTierHintForTest();

	let upstreamReceivedBody: Record<string, unknown> | null = null;
	const mockUpstream = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			upstreamReceivedBody = JSON.parse(Buffer.concat(chunks).toString());
			// Upstream returns SSE
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				'data: {"id":"chatcmpl-123","model":"big-pickle","choices":[{"index":0,"delta":{"role":"assistant","content":"hello world"}}]}\n\n',
			);
			res.write('data: {"id":"chatcmpl-123","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
			res.end("data: [DONE]\n\n");
		});
	});

	await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", () => resolve()));
	const mockPort = (mockUpstream.address() as { port: number }).port;

	// Stub globalThis.fetch to redirect to mockUpstream
	const realFetch = globalThis.fetch;
	globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
		const targetUrl = new URL(String(url));
		const redirectUrl = `http://127.0.0.1:${mockPort}${targetUrl.pathname}`;
		return realFetch(redirectUrl, init);
	}) as typeof fetch;

	const { server, port } = await startProxy(TEST_PORT);
	const effectivePort = port ?? TEST_PORT;

	try {
		const clientReq = http.request({
			hostname: "127.0.0.1",
			port: effectivePort,
			path: "/v1/chat/completions",
			method: "POST",
			headers: { "content-type": "application/json", ...authHeaders() },
		});

		const clientResPromise = new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
			(resolve, reject) => {
				clientReq.on("response", (res) => {
					const chunks: Buffer[] = [];
					res.on("data", (c) => chunks.push(c));
					res.on("end", () => {
						resolve({
							status: res.statusCode ?? 0,
							headers: res.headers,
							body: Buffer.concat(chunks).toString(),
						});
					});
				});
				clientReq.on("error", reject);
			},
		);

		// Client sends a tool-less, non-streaming request
		clientReq.write(
			JSON.stringify({
				model: "big-pickle",
				messages: [{ role: "user", content: "hi" }],
				stream: false,
			}),
		);
		clientReq.end();

		const clientRes = await clientResPromise;
		assert.equal(clientRes.status, 200);
		assert.ok(clientRes.headers["content-type"]?.includes("application/json"));

		// 1. Upstream received fingerprinted body: stream: true and the live 11-roster
		assert.ok(upstreamReceivedBody);
		const body1 = upstreamReceivedBody as Record<string, unknown>;
		assert.equal(body1.stream, true, "upstream must receive stream: true");
		assert.ok(Array.isArray(body1.tools), "tools must be present");
		const receivedTools = (body1.tools as Array<{ function: { name: string } }>).map(
			(t) => t.function.name,
		);
		for (const tool of FULL11_TOOL_NAMES) {
			assert.ok(receivedTools.includes(tool), `missing roster tool ${tool}`);
		}
		// Body-side axis: the system prompt must carry the env block, or upstream
		// answers 429 FreeUsageLimitError as if the quota were exhausted.
		const wireSystem = (body1.messages as Array<{ role: string; content: string }>).find(
			(message) => message.role === "system",
		);
		assert.ok(wireSystem, "the block needs a system message on the wire");
		assert.equal(wireSystem.content.match(/<env>[\s\S]*?<\/env>/g)?.length, 1, "exactly one pair reaches upstream");
		assert.match(wireSystem.content, /Working directory:/, "the load-bearing key is inside the pair");

		// 2. Non-streaming client received clean parsed JSON
		const parsedClientJson = JSON.parse(clientRes.body) as {
			choices: Array<{ message: { content: string; role: string } }>;
		};
		assert.equal(parsedClientJson.choices[0].message.role, "assistant");
		assert.equal(parsedClientJson.choices[0].message.content, "hello world");
	} finally {
		globalThis.fetch = realFetch;
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
		await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
		_resetUpstreamHealthForTest();
		_resetFreeTierHintForTest();
	}
});

test("proxy: OpenCode Responses request without tools (like advisor watchdog) receives tools and converts SSE to JSON", async () => {
	_resetUpstreamHealthForTest();
	_resetFreeTierHintForTest();

	let upstreamReceivedBody: Record<string, unknown> | null = null;
	const expectedResponseObj = {
		id: "resp_watchdog_123",
		object: "response",
		status: "completed",
		output: [
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "all clear" }],
			},
		],
	};

	const mockUpstream = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			upstreamReceivedBody = JSON.parse(Buffer.concat(chunks).toString());
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`event: response.created\ndata: {"type":"response.created","response":{"id":"resp_watchdog_123","status":"in_progress"}}\n\n`,
			);
			res.write(
				`event: response.completed\ndata: {"type":"response.completed","response":${JSON.stringify(expectedResponseObj)}}\n\n`,
			);
			res.end();
		});
	});

	await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", () => resolve()));
	const mockPort = (mockUpstream.address() as { port: number }).port;

	const realFetch = globalThis.fetch;
	globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
		const targetUrl = new URL(String(url));
		const redirectUrl = `http://127.0.0.1:${mockPort}${targetUrl.pathname}`;
		return realFetch(redirectUrl, init);
	}) as typeof fetch;

	const { server, port } = await startProxy(TEST_PORT + 1);
	const effectivePort = port ?? TEST_PORT + 1;

	try {
		const clientReq = http.request({
			hostname: "127.0.0.1",
			port: effectivePort,
			path: "/v1/responses",
			method: "POST",
			headers: { "content-type": "application/json", ...authHeaders() },
		});

		const clientResPromise = new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
			(resolve, reject) => {
				clientReq.on("response", (res) => {
					const chunks: Buffer[] = [];
					res.on("data", (c) => chunks.push(c));
					res.on("end", () => {
						resolve({
							status: res.statusCode ?? 0,
							headers: res.headers,
							body: Buffer.concat(chunks).toString(),
						});
					});
				});
				clientReq.on("error", reject);
			},
		);

		// Advisor sends minimal prompt without tools and stream: false
		clientReq.write(
			JSON.stringify({
				model: "nemotron-3.5-super-vl-free",
				input: "watchdog inspection",
				stream: false,
			}),
		);
		clientReq.end();

		const clientRes = await clientResPromise;
		assert.equal(clientRes.status, 200);
		assert.ok(clientRes.headers["content-type"]?.includes("application/json"));

		// 1. Upstream received fingerprinted body: stream: true, store: false, flat 11-roster
		assert.ok(upstreamReceivedBody);
		const body2 = upstreamReceivedBody as Record<string, unknown>;
		assert.equal(body2.stream, true);
		assert.equal(body2.store, false);
		assert.ok(Array.isArray(body2.tools));
		const receivedToolNames = (body2.tools as Array<{ name: string }>).map((t) => t.name);
		for (const tool of FULL11_TOOL_NAMES) {
			assert.ok(receivedToolNames.includes(tool), `missing roster tool ${tool}`);
		}
		// Body-side axis on the responses wire: hosts that send no `instructions`
		// (the advisor watchdog) get one carrying the env block.
		assert.equal(typeof body2.instructions, "string", "upstream must read the block from instructions");
		assert.equal((body2.instructions as string).match(/<env>[\s\S]*?<\/env>/g)?.length, 1);
		assert.match(body2.instructions as string, /Working directory:/);

		// 2. Client received clean completed response object
		const parsed = JSON.parse(clientRes.body) as typeof expectedResponseObj;
		assert.deepEqual(parsed, expectedResponseObj);
	} finally {
		globalThis.fetch = realFetch;
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
		await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
		_resetUpstreamHealthForTest();
		_resetFreeTierHintForTest();
	}
});

test("proxy: upstream receives live UA + ses_ headers with stream:true and the full 11 roster", async () => {
	_resetUpstreamHealthForTest();
	_resetFreeTierHintForTest();

	let upstreamReceivedBody: Record<string, unknown> | null = null;
	let upstreamHeaders: Record<string, string> = {};
	const mockUpstream = http.createServer((req, res) => {
		upstreamHeaders = {};
		for (const [k, v] of Object.entries(req.headers)) {
			if (typeof v === "string") upstreamHeaders[k] = v;
		}
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			upstreamReceivedBody = JSON.parse(Buffer.concat(chunks).toString());
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				'data: {"id":"chatcmpl-456","model":"big-pickle","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"}}]}\n\n',
			);
			res.end("data: [DONE]\n\n");
		});
	});

	await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", () => resolve()));
	const mockPort = (mockUpstream.address() as { port: number }).port;

	const realFetch = globalThis.fetch;
	globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
		const targetUrl = new URL(String(url));
		const redirectUrl = `http://127.0.0.1:${mockPort}${targetUrl.pathname}`;
		return realFetch(redirectUrl, init);
	}) as typeof fetch;

	const { server, port } = await startProxy(TEST_PORT + 2);
	const effectivePort = port ?? TEST_PORT + 2;

	try {
		const clientRes = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
			(resolve, reject) => {
				const clientReq = http.request(
					{
						hostname: "127.0.0.1",
						port: effectivePort,
						path: "/v1/chat/completions",
						method: "POST",
						headers: { "content-type": "application/json", ...authHeaders() },
					},
					(res) => {
						const chunks: Buffer[] = [];
						res.on("data", (c) => chunks.push(c));
						res.on("end", () => {
							resolve({
								status: res.statusCode ?? 0,
								headers: res.headers,
								body: Buffer.concat(chunks).toString(),
							});
						});
					},
				);
				clientReq.on("error", reject);
				clientReq.write(JSON.stringify({ model: "big-pickle", messages: [{ role: "user", content: "hi" }] }));
				clientReq.end();
			},
		);
		assert.equal(clientRes.status, 200);
		assert.ok(clientRes.headers["content-type"]?.includes("application/json"), "SSE converted back for non-streaming client");

		// Gate axes on the wire (v2.5.1): 4-token UA, session + affinity IDs,
		// 11 tools, stream with usage accounting.
		assert.ok(/^opencode\/latest\/\d+\.\d+\.\d+\/cli$/.test(upstreamHeaders["user-agent"] ?? ""), `live UA header: ${upstreamHeaders["user-agent"]}`);
		assert.ok(
			/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(upstreamHeaders["x-opencode-session"] ?? ""),
			`ses_ header shape: ${upstreamHeaders["x-opencode-session"]}`,
		);
		assert.equal(upstreamHeaders["x-opencode-session-id"], upstreamHeaders["x-opencode-session"]);
		assert.equal(upstreamHeaders["x-session-affinity"], upstreamHeaders["x-opencode-session"], "v2.5.1 stamps canonical ses_* affinity");
		assert.equal(upstreamHeaders["x-session-id"], upstreamHeaders["x-opencode-session"], "v2.5.1 stamps canonical ses_* session id");
		assert.equal(upstreamHeaders["x-opencode-request"], undefined, "v2.5.1 omits legacy x-opencode-request");
		assert.equal(upstreamHeaders["x-opencode-project"], "global", "global outside a repo");
		assert.equal(upstreamHeaders["x-opencode-client"], "cli");
		const received: unknown = upstreamReceivedBody;
		assert.ok(received && typeof received === "object" && "stream" in received && "tools" in received);
		assert.equal(received.stream, true);
		assert.deepEqual((received as Record<string, unknown>).stream_options, { include_usage: true }, "compat lane usage accounting");
		assert.ok(Array.isArray(received.tools), "tools must be present");
		const names = received.tools.map((t) => toolNameOf(t));
		assert.deepEqual([...names].sort(), ["bash", "edit", "glob", "grep", "read", "skill", "task", "todowrite", "webfetch", "websearch", "write"]);
	} finally {
		globalThis.fetch = realFetch;
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
		await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
		_resetUpstreamHealthForTest();
		_resetFreeTierHintForTest();
	}
});
