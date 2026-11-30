import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, Type } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { SessionManager } from "../../../coding-agent/src/core/session-manager.ts";
import { createReadTool } from "../../../coding-agent/src/core/tools/read.ts";
import { createHarness } from "../../../coding-agent/test/suite/harness.ts";
import debugTrace from "../../scripts/debug-trace.ts";

function readSessionTrace(manager: SessionManager) {
	const entries = readFileSync(manager.getSessionFile()!, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const trace = entries
		.filter((entry) => entry.type === "custom" && entry.customType === "enhanced-debug-trace")
		.map((entry) => entry.data);
	return { entries, trace };
}

it("persists public decisions and correlated tool outcomes without copying tool bodies or thinking into trace entries", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-debug-trace-"));
	const manager = SessionManager.create(root, root);
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			debugTrace,
			(pi) => {
				pi.registerTool({
					name: "run_tests",
					label: "test",
					description: "Fixture pytest result",
					parameters: Type.Object({}),
					async execute() {
						return {
							isError: true,
							content: [{ type: "text", text: "private-stdout" }],
							details: { status: "failed", exitCode: 1, passed: 2, failed: 1, output: "private-stdout" },
						};
					},
				});
				pi.registerTool({
					name: "enhanced_memory_search",
					label: "memory",
					description: "Fixture search",
					parameters: Type.Object({ query: Type.String() }),
					async execute() {
						return {
							content: [{ type: "text", text: "private-memory" }],
							details: { count: 1, retrieval: { mode: "lexical", fallbackReason: "qdrant-unavailable" } },
						};
					},
				});
			},
		],
	});
	try {
		await harness.session.bindExtensions({ mode: "tui" });
		let modelContext: string | undefined;
		let systemPrompt: string | undefined;
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxThinking("private-thought"),
					fauxText("操作说明：先运行测试复现问题。 API_KEY=fixture-secret-value"),
					fauxToolCall("run_tests", {}, { id: "check" }),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				modelContext = JSON.stringify(context.messages);
				systemPrompt = JSON.stringify(context.messages.filter((message) => message.role === "system"));
				return fauxAssistantMessage(
					[
						fauxText("操作说明：刚才有一项失败，查询相关经验。"),
						fauxToolCall("enhanced_memory_search", { query: "private-query" }, { id: "lookup" }),
					],
					{ stopReason: "toolUse" },
				);
			},
		]);
		await harness.session.prompt("Debug this fixture");
		const assistantOutcomes = harness.session.messages
			.filter((message) => message.role === "assistant")
			.map((message) => ({ stopReason: message.stopReason, error: message.errorMessage }));
		// This fixture deliberately omits the Memory disclosure policy. The third request must be blocked.
		expect(assistantOutcomes).toMatchObject([
			{ stopReason: "toolUse" },
			{ stopReason: "toolUse" },
			{ stopReason: "error", error: expect.stringContaining("memoryContext") },
		]);
		expect(harness.getPendingResponseCount()).toBe(0);
		expect(systemPrompt).toContain("操作说明");
		expect(modelContext).toContain("check");
		expect(modelContext).not.toContain("enhanced-debug-trace");
		const { entries, trace } = readSessionTrace(manager);
		expect(trace.filter((row) => row.event === "tool_start").map((row) => row.callId)).toEqual(["check", "lookup"]);
		expect(trace.filter((row) => row.event === "tool_end")).toMatchObject([
			{
				turn: 1,
				callId: "check",
				tool: "run_tests",
				isError: true,
				durationMs: expect.any(Number),
				status: "failed",
				exitCode: 1,
				passed: 2,
				failed: 1,
			},
			{ turn: 2, callId: "lookup", isError: false, mode: "lexical", fallbackReason: "qdrant-unavailable", count: 1 },
		]);
		const turns = trace.filter((row) => row.event === "turn_end");
		expect(turns).toHaveLength(3);
		expect(new Set(trace.map((row) => row.run)).size).toBe(1);
		expect(turns[0].note).toBe("先运行测试复现问题。 API_KEY=[REDACTED]");
		expect(turns[1].note).toBe("刚才有一项失败，查询相关经验。");
		expect(turns[2].note).toBeUndefined();
		expect(turns[2].stopReason).toBe("error");
		expect(entries.find((entry) => entry.id === turns[0].toolResultEntryIds[0])?.message.toolCallId).toBe("check");
		expect(JSON.stringify(trace)).not.toMatch(/fixture-secret-value|private-(stdout|memory|thought|query)/u);
	} finally {
		harness.cleanup();
		rmSync(root, { recursive: true, force: true });
	}
});

it("keeps both same-turn file reads traceable through a successful session", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-debug-read-"));
	const manager = SessionManager.create(root, root);
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		tools: [createReadTool(root)],
		extensionFactories: [debugTrace],
	});
	try {
		const content = "真实文件内容";
		writeFileSync(join(root, "sample.txt"), content);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("read", { path: "sample.txt" }, { id: "first" }),
					fauxToolCall("read", { path: "sample.txt" }, { id: "second" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("完成。"),
		]);
		await harness.session.prompt("Read the fixture");
		const { trace } = readSessionTrace(manager);
		expect(JSON.stringify(trace)).not.toContain(content);
		const results = trace.filter((row) => row.event === "tool_end");
		expect(results).toHaveLength(2);
		expect(results.map((row) => row.callId).sort()).toEqual(["first", "second"]);
		for (const result of results) {
			expect(result).toMatchObject({ turn: 1, tool: "read", isError: false, textBytes: Buffer.byteLength(content) });
		}
		const turns = trace.filter((row) => row.event === "turn_end");
		expect(turns[0].toolResultEntryIds).toHaveLength(2);
		expect(turns[1].stopReason).toBe("stop");
	} finally {
		harness.cleanup();
		rmSync(root, { recursive: true, force: true });
	}
});
