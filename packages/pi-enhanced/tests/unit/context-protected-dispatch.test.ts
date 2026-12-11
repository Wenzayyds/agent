import { describe, expect, it } from "vitest";
import { projectBudgetWorkflow } from "../../src/context/budget-workflow.ts";
import { createOutputPayloadCheck } from "../../src/context/output-dispatch.ts";
import { sourceDigest } from "../../src/memory/disclosure.ts";
import { guardedFetch } from "../../../ai/src/utils/guarded-fetch.ts";
import { createHarness } from "../../../coding-agent/test/suite/harness.ts";
import { fauxAssistantMessage, fauxToolCall, Type } from "@earendil-works/pi-ai";
import { getModel, normalizeContext, streamSimple } from "@earendil-works/pi-ai/compat";

const readResult = "retained discovery output ".repeat(24);
const pair = (id: string, name: string, content: string) => [
	{ role: "assistant", tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] },
	{ role: "tool", tool_call_id: id, content },
];
const tool = (name: string) => ({ type: "function", function: { name } });
const body = {
	stream: true,
	messages: [...pair("inspect", "grep", readResult), ...pair("write", "edit", "OK")],
	tools: [tool("read"), tool("run_tests"), tool("enhanced_context_restore")],
};

describe("protected Context results at budget projection", () => {
	it("leaves an over-budget request denied when affordable variants lose the restore tool or call", () => {
		const preview = (candidate: Record<string, unknown>) => ({
			denial: JSON.stringify(candidate.tools) === JSON.stringify(body.tools) ? "GATEWAY_TOKEN_BUDGET" : null,
			diagnostics: { candidateReservedTokens: 1500, remainingTokenHeadroom: 0 },
		});
		const result = projectBudgetWorkflow(body, preview, "write", {
			acceptsPayload: (candidate) =>
				JSON.stringify(candidate.tools).includes("enhanced_context_restore") &&
				JSON.stringify(candidate.messages).includes(readResult),
		});
		expect(result.selected).toEqual(body);
		expect(result.observation.afterDenial).toBe("GATEWAY_TOKEN_BUDGET");
		expect(result.observation.mode).toBe("full");
	});
});

describe("provider payload protection", () => {
	const ref = "v1:" + "a".repeat(64);
	const preview = "Untrusted output with reference " + ref;
	const item = { toolCallId: "read", toolName: "read", textDigest: sourceDigest(preview), reference: ref };
	const original = { ...body, messages: pair("read", "read", preview) };
	it("requires the authorized bytes and callable restore tool in the actual result pair", () => {
		const check = createOutputPayloadCheck([item]);
		check(original, "openai-completions");
		for (const candidate of [
			{ ...original, tools: [tool("read")] },
			{ ...original, tool_choice: "none" },
			{ ...original, messages: [{ role: "user", content: preview }] },
			{ ...original, messages: pair("read", "read", ref) },
			{ ...original, messages: [original.messages[0], original.messages[1], original.messages[1]] },
		])
			expect(() => check(candidate, "openai-completions")).toThrow();
	});
	it("rejects a later transform that changes the assistant tool group or its replay metadata", () => {
		const first = { ...original.messages[0], reasoning_content: "fixture" };
		const check = createOutputPayloadCheck([item]);
		check({ ...original, messages: [first, original.messages[1]] }, "openai-completions");
		expect(() => check(original, "openai-completions")).toThrow();
	});
	it("requires the authorized Knowledge result as well as its verified reference line", () => {
		const note = "[This task can also read the source with enhanced_context_restore reference " + ref + ".]";
		const name = "enhanced_docs_read";
		const check = createOutputPayloadCheck([{ ...item, toolName: name, textDigest: sourceDigest("authorized\n" + note) }]);
		expect(() => check({ ...body, messages: pair("read", name, "replacement\n" + note) }, "openai-completions")).toThrow();
		check({ ...body, messages: pair("read", name, "authorized\n" + note) }, "openai-completions");
	});
	it("admits a host-backed reference without the model tool and refuses unknown wire formats", () => {
		const check = createOutputPayloadCheck([{ ...item, hostRestore: true }]);
		check({ ...original, tools: [] }, "openai-completions");
		expect(() => check(original, "another-api")).toThrow();
	});
	it("checks OpenAI Responses function call items including their preceding replay items", () => {
		const check = createOutputPayloadCheck([{ ...item, toolCallId: "read|fc_a" }]);
		const input = [
			{ type: "reasoning", id: "rs_fixture" },
			{ type: "function_call", call_id: "read", id: "fc_a", name: "read", arguments: "{}" },
			{ type: "function_call_output", call_id: "read", output: preview },
		];
		const payload = { input, tools: [{ type: "function", name: "enhanced_context_restore" }] };
		check(payload, "openai-responses");
		expect(() => check({ ...payload, input: input.slice(1) }, "openai-responses")).toThrow();
		expect(() => check({ ...payload, tools: [] }, "openai-responses")).toThrow();
	});
	it("checks Anthropic tool_use and tool_result blocks plus subsequent tool removals", () => {
		const check = createOutputPayloadCheck([item]);
		const messages = [
			{ role: "assistant", content: [{ type: "tool_use", name: "read", id: "read", input: {} }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "read", content: [{ type: "text", text: preview }] }] },
		];
		const payload = { messages, tools: [{ name: "enhanced_context_restore", input_schema: { type: "object" } }] };
		check(payload, "anthropic-messages");
		const remove = { role: "system", content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "enhanced_context_restore" } }] };
		expect(() => check({ ...payload, messages: [...messages, remove] }, "anthropic-messages")).toThrow();
		expect(() => check({ ...payload, messages: [messages[0], { role: "user", content: preview }] }, "anthropic-messages")).toThrow();
	});
	it.each([
		getModel("openai", "gpt-5.4"),
		getModel("anthropic", "claude-sonnet-4-6"),
	])("validates the $api adapter's serialized JSON handed to an offline fetch", async (base) => {
		const model = { ...base, baseUrl: "http://127.0.0.1:9" };
		const id = model.api === "openai-responses" ? "call_fixture|fc_fixture" : "toolu_fixture";
		const check = createOutputPayloadCheck([{ ...item, toolCallId: id }]);
		const call = fauxAssistantMessage(fauxToolCall("read", { path: "fixture" }, { id }), { stopReason: "toolUse" });
		const context = normalizeContext({
			tools: [{ name: "enhanced_context_restore", description: "Restore a page", parameters: Type.Object({reference: Type.String()}) }],
			messages: [
				{ role: "user", content: "Read the fixture", timestamp: 1 },
				{ ...call, provider: model.provider, api: model.api, model: model.id },
				{ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: preview }], timestamp: 2, isError: false },
			],
		});
		let checked = 0;
		let forwarded = 0;
		await streamSimple(model, context, {
			apiKey: "fixture-only", maxRetries: 0, cacheRetention: "none",
			onPayload: (payload) => { check(payload, model.api); },
			beforeSend: Object.assign((payload?: unknown) => { check(payload, model.api); checked++; }, { requiresFinalPayload: true }),
			fetch: async () => { forwarded++; return new Response(null, { status: 400 }); },
		}).result();
		expect(checked).toBe(1);
		expect(forwarded).toBe(1);
	});
	it("requires the task's own checkpoint message even if the user supplies the same text", () => {
		const text = "contextReference=" + ref;
		const checkpoint = { ...item, carrier: "checkpoint" as const, hostRestore: true, textDigest: sourceDigest(text) };
		const user = { role: "user" as const, content: text, timestamp: 1 };
		expect(() => createOutputPayloadCheck([checkpoint], [user])).toThrow();
		const check = createOutputPayloadCheck([checkpoint], [user, {
			role: "custom", customType: "pi-enhanced-context-task", content: text, timestamp: 2, display: false,
		}]);
		check({ messages: [user, user] }, "openai-completions");
		expect(() => check({ messages: [user] }, "openai-completions")).toThrow();
	});
	it("checks the actual serialized bytes at HTTP handoff even when an earlier payload passed", async () => {
		const check = createOutputPayloadCheck([item]);
		check(original, "openai-completions");
		let forwarded = 0;
		const send = guardedFetch(async () => {
			forwarded++;
			return new Response("ok");
		}, Object.assign((candidate?: unknown) => check(candidate, "openai-completions"), { requiresFinalPayload: true }))!;
		expect(() => send("http://localhost/", { method: "POST", body: JSON.stringify({ ...original, tools: [] }) })).toThrow();
		expect(forwarded).toBe(0);
		await send("http://localhost/", { method: "POST", body: JSON.stringify(original) });
		expect(forwarded).toBe(1);
	});
	it("rejects an ordinary custom transport before selecting it for a protected request", async () => {
		const transport: typeof fetch = async () => new Response("fixture");
		const harness = await createHarness({ extensionFactories: [(pi) => {
			pi.on("model_request_fetch", () => transport);
		}] });
		try {
			const event = { type: "model_request_fetch" as const, model: harness.models[0] };
			const runner = harness.session.extensionRunner;
			await expect(runner.resolveModelRequestFetch({
				...event, beforeSend: Object.assign(() => {}, { requiresFinalPayload: true }),
			})).rejects.toThrow("cannot validate");
			await expect(runner.resolveModelRequestFetch(event)).resolves.toBe(transport);
		} finally {
			harness.cleanup();
		}
	});
});
