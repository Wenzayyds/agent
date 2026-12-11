import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { afterEach, expect, it } from "vitest";
import { startBudgetGateway } from "../../benchmarks/real-agent/budget-gateway.ts";
import { createEvidenceRequest, type EvidenceModelCall } from "../../src/memory/evidence-model.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function gatewayFor(reply: (body: string, auth: string | undefined, res: ServerResponse) => void) {
	const upstream = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		reply(Buffer.concat(chunks).toString("utf8"), req.headers.authorization, res);
	});
	upstream.listen(0, "127.0.0.1");
	await once(upstream, "listening");
	cleanup.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
	const address = upstream.address();
	if (!address || typeof address === "string") throw Error("Missing loopback address");
	const gw = await startBudgetGateway({
		runId: "memory-evidence-error",
		upstreamBaseUrl: `http://127.0.0.1:${address.port}`,
		upstreamApiKey: "private-upstream-fixture",
		clientToken: "private-client-fixture",
		adminToken: "private-admin-fixture",
		allowedModel: "stub",
		pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
		limits: {
			maxRequests: 3,
			maxTotalTokens: 50_000,
			maxTotalCostUsd: 1,
			maxConcurrency: 1,
			requestTimeoutMs: 3000,
			maxOutputTokensPerRequest: 1024,
			maxRequestBytes: 50_000,
		},
	});
	cleanup.push(() => gw.close());
	return gw;
}

async function rejectedCall(status: number, errorBody: (echo: string) => string) {
	let forwarded = 0;
	const gw = await gatewayFor((body, auth, res) => {
		forwarded++;
		res.writeHead(status, { "content-type": "application/json" }).end(errorBody(body + " " + auth));
	});
	const calls: EvidenceModelCall[] = [];
	const request = createEvidenceRequest({
		endpoint: gw.url,
		model: "stub",
		gateway: { clientToken: "private-client-fixture" },
		onCall: (call) => calls.push(call),
	});
	await expect(
		request("judge", "private-instruction-fixture", { query: "private-user-fixture" }, 1024, (v) => v),
	).rejects.toMatchObject({ code: "unavailable" });
	expect(forwarded).toBe(1);
	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject({ ok: false, inputTokens: null, outputTokens: null });
	expect(JSON.stringify(calls[0])).not.toContain("private-");
	expect(gw.status()).toMatchObject({
		state: "failed_closed",
		requestAttempts: 1,
		requestsStarted: 1,
		actualTotalTokens: 0,
		requestOutcomes: [{ httpStatus: status, usageSeen: false }],
	});
	expect(gw.status().committedCostUpperBoundUsd).toBeGreaterThan(0);
	return calls[0].providerError;
}

it("puts the JSON output requirement in the final system message regardless of the user text", async () => {
	const bodies: Array<{ response_format: unknown; messages: Array<{ role: string; content: string }> }> = [];
	const gw = await gatewayFor((body, _auth, res) => {
		bodies.push(JSON.parse(body));
		const event = {
			choices: [{ index: 0, delta: { content: "{}" }, finish_reason: "stop" }],
			usage: { prompt_tokens: 3, completion_tokens: 1 },
		};
		res.writeHead(200, { "content-type": "text/event-stream" }).end(
			`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`,
		);
	});
	const request = createEvidenceRequest({
		endpoint: gw.url,
		model: "stub",
		gateway: { clientToken: "private-client-fixture" },
	});
	for (const [instruction, query] of [
		["Evaluate the records.", "private-query"],
		["Evaluate the records.", "private-query already mentions JSON"],
		["Evaluate the records. Each input is a JSON object.", "private-query"],
	]) {
		await expect(request("judge", instruction, { query }, 1024, (v) => v)).resolves.toEqual({});
		const wire = bodies.at(-1)!;
		expect(wire.response_format).toEqual({ type: "json_object" });
		expect(wire.messages).toEqual([
			{
				role: "system",
				content: expect.stringMatching(/Evaluate the records\.[\s\S]*\bReturn only a JSON object\b/i),
			},
			{ role: "user", content: JSON.stringify({ query }) },
		]);
	}
	expect(bodies).toHaveLength(3);
	expect(gw.status().requestsCompleted).toBe(3);
});

it("records a JSON-mode 400 through the Gateway without retaining echoed messages, keys or opaque fields", async () => {
	const diagnostic = await rejectedCall(400, (echo) =>
		JSON.stringify({
			error: {
				type: "invalid_request_error",
				message: `'messages' must contain the word 'json' in some form, to use 'response_format' of type 'json_object'. ${echo}`,
				code: "private-provider-code",
				param: "private-provider-param",
			},
			trace: echo,
		}),
	);
	expect(diagnostic).toMatchObject({
		httpStatus: 400,
		type: "invalid_request_error",
		message: expect.stringMatching(/messages.*JSON/i),
	});
});

it.each([
	"response_format is not supported with this model.",
	"Invalid parameter: 'response_format' of type 'json_object' is not supported with this model.",
])("recognizes an unsupported provider format from %s", async (message) => {
	const diagnostic = await rejectedCall(422, (echo) =>
		JSON.stringify({
			error: { type: "invalid_request_error", message: `${message} ${echo}` },
		}),
	);
	expect(diagnostic).toMatchObject({
		httpStatus: 422,
		type: "invalid_request_error",
		message: expect.stringMatching(/response_format.*support/i),
	});
});

it.each([
	["response_format", "invalid_request_error", "An unexpected format was supplied.", "details unavailable"],
	["max_tokens", "invalid_request_error", "max_tokens is too large: 9000.", "max_tokens.*limit"],
	[
		"max_tokens",
		"invalid_request_error",
		"Invalid max_tokens value, the valid range of max_tokens is [1, 8192].",
		"max_tokens.*limit",
	],
	["messages", "context_length_exceeded", "Your private conversation is too long.", "context length"],
	[
		"messages",
		"invalid_request_error",
		"This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.",
		"context length",
	],
	["max_tokens", "invalid_request_error", "Invalid max_tokens: expected an integer.", "details unavailable"],
])("records only the recognized parameter and reason for %s, %s, %s", async (param, code, message, reason) => {
	const diagnostic = await rejectedCall(400, (echo) =>
		JSON.stringify({
			error: { type: "invalid_request_error", param, code, message: message + " " + echo },
		}),
	);
	expect(diagnostic).toEqual({
		httpStatus: 400,
		type: "invalid_request_error",
		param,
		message: expect.stringMatching(new RegExp(reason, "i")),
	});
	expect(diagnostic?.message).not.toMatch(/8192|9000|private/i);
});

it.each([
	[
		"unknown error fields",
		(echo: string) => JSON.stringify({ error: { type: "private-type", code: "private-code", message: echo } }),
	],
	[
		"an error phrase inside quoted user input",
		() =>
			JSON.stringify({ error: { message: "Invalid input. User text: 'messages' must contain the word 'json'." } }),
	],
	["empty body", () => ""],
	["empty object", () => "{}"],
	["unexpected structure", () => '{"error":["private-message"]}'],
	["malformed body", () => "private-plain-text"],
	["truncated JSON", () => '{"error":{"message":"private-truncated'],
	[
		"oversized envelope",
		() => JSON.stringify({ error: { type: "invalid_request_error", message: "x".repeat(32_768) } }),
	],
] as const)("keeps HTTP status and withholds untrusted details for %s", async (_name, body) => {
	const diagnostic = await rejectedCall(503, body);
	expect(diagnostic).toEqual({ httpStatus: 503, type: "unknown", message: "Provider error details unavailable." });
});
