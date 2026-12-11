import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { ContextMessage } from "../../src/context/contracts.ts";
import { injectActiveTask } from "../../src/context/task-source.ts";
import { processToolOutputs } from "../../src/context/tool-output.ts";
import type { ScopedTaskSummary } from "../../src/task-manager/contracts.ts";

const config = { enabled: true, maximumTextCharacters: 600, offload: true };
const reference = `v1:${"b".repeat(64)}`;
const prompt: ContextMessage = { role: "user", content: "continue", timestamp: 1 };
function pair(name: string, text: string): [ContextMessage, ToolResultMessage] {
	const call = fauxToolCall(name, {});
	return [fauxAssistantMessage([call], { stopReason: "toolUse" }),
		{ role: "toolResult", toolName: name, toolCallId: call.id, content: [{ type: "text", text }], isError: false, timestamp: 3 }];
}

describe("request-scoped tool output decisions", () => {
	it("still redacts text when a mismatched call name prevents issuing a reference", () => {
		const marker = "ghp_" + "x".repeat(30);
		const [call, result] = pair("read", marker);
		const ambiguous = { ...result, toolName: "grep" };
		const view = processToolOutputs([call, ambiguous], { config, channel: "tool", taskId: "task" });
		expect(JSON.stringify(view.messages)).not.toContain(marker);
		expect(view.states.get(view.messages[1])?.protection).toBeUndefined();
		expect(ambiguous.content[0]).toEqual({ type: "text", text: marker });
	});
	it("protects a short current task test receipt at dispatch without pinning the previous turn's receipt", () => {
		const [call, receipt] = pair("run_tests", "1 failed: expected 3, got 1");
		const input = [prompt, call, receipt];
		const current = processToolOutputs(input, { config, taskId: "active" });
		expect(current.messages[2]).toBe(receipt);
		expect(current.states.get(receipt)).toMatchObject({ representation: "original", retention: "required", recoveryAvailable: false });
		const later = processToolOutputs([...input, prompt], { config, taskId: "active" });
		expect(later.states.get(receipt)?.retention).toBe("optional");
	});

	it("keeps a verified reference discoverable and rejects mismatched or ambiguous candidates", () => {
		const raw = "0123456789".repeat(300);
		const [call, result] = pair("read", raw);
		const input = [prompt, call, result, prompt];
		const stored = { entryId: "entry", reference, message: result, text: raw };
		const options = { config, taskId: "active", channel: "tool" as const };
		const bound = processToolOutputs(input, { ...options, stored: [stored] });
		expect(bound.truncated).toBe(0);
		expect(bound.states.get(bound.messages[2])).toMatchObject({ representation: "offloaded", retention: "recoverable", recoveryAvailable: true, protection: { reference, entryId: "entry" } });
		for (const sources of [[], [{ ...stored, text: "bad digest" }], [stored, { ...stored, entryId: "other" }]]) {
			const view = processToolOutputs(input, { ...options, stored: sources });
			expect(view.states.get(view.messages[2])).toEqual({ representation: "truncated", retention: "optional", recoveryAvailable: false });
			expect(JSON.stringify(view.messages)).not.toContain(reference);
		}
	});

	it("keeps the authorized structured Memory evidence readable by its final source policy", () => {
		const raw = JSON.stringify({ evidence: ["verified project datum ".repeat(100)] });
		const [call, result] = pair("enhanced_memory_search", raw);
		result.details = { retrieval: { evidenceView: { status: "judged" } } };
		const stored = { entryId: "entry", reference, message: result, text: raw };
		const output = processToolOutputs([prompt, call, result], { config, stored: [stored], taskId: "task", channel: "tool" });
		expect(output.messages[2]).toBe(result);
		expect(output.states.get(result)).toMatchObject({ representation: "original", retention: "required" });
	});

	it("only advertises checkpoint references revalidated for this request", async () => {
		const stale = `v1:${"a".repeat(64)}`;
		const task: ScopedTaskSummary = { taskId: "task", projectId: "project", sessionId: "session", branchLeafId: null,
			goal: "repair", status: "running", revision: 1, planRevision: 1, reconciliationCount: 0, observedAt: 1, steps: [],
			checkpointContextReferences: [stale, reference] };
		const opts = { messages: [prompt], reader: { getActive: async () => task, get: async () => task },
			projectRoot: "/project", sessionId: "session", branchLeafId: null,
			config: { enabled: true, maximumTextCharacters: 2000, readerTimeoutMs: 100 } };
		const withRoute = await injectActiveTask({ ...opts, availableReferences: new Set([reference]) });
		expect(withRoute.includedReferences).toEqual([reference]);
		expect(JSON.stringify(withRoute.messages)).not.toContain(stale);
		const withoutRoute = await injectActiveTask(opts);
		expect(withoutRoute.includedReferences).toEqual([]);
		expect(JSON.stringify(withoutRoute.messages)).not.toContain(reference);
	});
});
