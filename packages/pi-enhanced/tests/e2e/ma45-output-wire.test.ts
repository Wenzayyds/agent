import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { storedBudget } from "../../benchmarks/real-agent/budget-persistence.ts";
import { createProjectScope } from "../../src/memory/project-scope.ts";
import { runMultiLocal } from "../../src/multi-local/coordinator.ts";
import { ENHANCED_CONFIG_FILE } from "../../src/shared/config.ts";
import { createTaskStorageScope } from "../../src/task-manager/provider.ts";
import {
	close,
	dockerImageAvailable,
	sandboxConfigForTesting,
	startStubProvider,
	textSse,
	toolCallSse,
} from "../fixtures/runner-support.ts";

const image =
	process.env.PI_TEST_PYTEST_IMAGE ?? "sha256:309133b814f07b1ec715984cdaf5c35f26cf1e0500bc85732442b69af5ca753f";
const source = "def advance(value):\n    return value\n";
const file = "counter.py";
const draft = JSON.stringify({
	kind: "draft",
	draft: {
		criteria: [{ id: "advance", text: "Advance zero by one." }],
		cases: [{ id: "zero", criterionId: "advance", module: "counter", call: "advance", args: [0], expected: 1 }],
	},
});
type Scenario =
	| "repair"
	| "cost-headroom"
	| "request-headroom"
	| "reasoning"
	| "partial-draft"
	| "invalid-json"
	| "partial-tool"
	| "partial-arguments";
function edit(oldText: string, newText: string, sequence: number) {
	return toolCallSse("edit", { path: file, edits: [{ oldText, newText }] }, 145 + sequence, 24);
}
function reply(scenario: Scenario, sequence: number) {
	if (scenario === "reasoning")
		return textSse("Only internal deliberation", 125, 40)
			.replace('"content":', '"reasoning_content":')
			.replace('"finish_reason":"stop"', '"finish_reason":"length"');
	if (scenario === "partial-draft" || scenario === "invalid-json") {
		const partial = textSse(draft.slice(0, -5), 125, 42);
		return scenario === "partial-draft"
			? partial.replace('"finish_reason":"stop"', '"finish_reason":"length"')
			: partial;
	}
	if (scenario === "repair") {
		switch (sequence) {
			case 1:
				return textSse(JSON.stringify({ kind: "draft", draft: { criteria: [], cases: [] } }), 110, 20);
			case 2:
				return textSse(draft, 140, 64);
			case 3:
				return edit("return value", "return value + 2", sequence);
			case 5:
				return textSse(
					JSON.stringify({ cause: "implementation", recommendation: "inspect-implementation", file }),
					160,
					36,
				);
			case 6:
				return edit("return value + 2", "return value + 1", sequence);
			default:
				return toolCallSse("finish_repair", {}, 132, 6);
		}
	}
	if (sequence === 1) return textSse(draft, 140, 64);
	if (scenario === "partial-arguments") {
		const frames = edit("return value", "return value + 7", sequence).split("\n\n");
		const first = JSON.parse(frames[0].slice("data: ".length));
		const call = first.choices[0].delta.tool_calls[0].function;
		call.arguments = call.arguments.slice(0, -1);
		frames[0] = "data: " + JSON.stringify(first);
		return frames.join("\n\n");
	}
	if (scenario === "partial-tool")
		return edit("return value", "return value + 7", sequence).replace(
			'"finish_reason":"tool_calls"',
			'"finish_reason":"length"',
		);
	if (sequence === 2) return edit("return value", "return value + 2", sequence);
	if (sequence === 4) return edit("return value + 2", "return value + 1", sequence);
	return textSse("Edited the function.", 132, 6);
}

async function exercise(scenario: Scenario) {
	const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ma45-output-"));
	const workspace = join(root, "workspace");
	const agentDir = join(root, "agent");
	mkdirSync(workspace);
	mkdirSync(agentDir);
	writeFileSync(join(workspace, file), source);
	writeFileSync(
		join(agentDir, ENHANCED_CONFIG_FILE),
		JSON.stringify({
			budget: {
				tier: "premium",
				maxRequests: scenario === "request-headroom" ? 2 : 12,
				maxTotalCostUsd: scenario === "cost-headroom" ? 0.012 : 0.15,
			},
			multiAgentOutputTokens: { revision: 6144, diagnosis: 3072, final: 768 },
		}),
	);
	const wire: { model: unknown; maxTokens: unknown; jsonMode: unknown; includesFailure: boolean }[] = [];
	const tools: { role: string; name: string; denied: boolean }[] = [];
	const stub = await startStubProvider((body, response) => {
		wire.push({
			model: body.model,
			maxTokens: body.max_tokens,
			jsonMode: body.response_format,
			includesFailure: JSON.stringify(body.messages).includes("failedTest"),
		});
		response.writeHead(200, { "Content-Type": "text/event-stream" }).end(reply(scenario, wire.length));
	});
	try {
		const result = await runMultiLocal(
			{
				agentDir,
				sandbox: sandboxConfigForTesting({ workspace, runId: randomUUID(), containerOwner: randomUUID() }),
				pytest: { image, files: [file], tests: [] },
				provider: {
					baseUrl: stub.url,
					apiKey: "mock-upstream-key",
					modelId: "deepseek-flash",
					pricing: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2 },
				},
				onTool: (role, name, denied) => tools.push({ role, name, denied }),
			},
			{
				goal: "Make advance(value) return the integer plus one.",
				editFiles: [file],
				testSource: "generated",
				intent: "bug",
				diagnose: scenario === "repair",
			},
		);
		const scope = createTaskStorageScope(createProjectScope({ cwd: workspace, agentDir }), agentDir);
		const ledger = storedBudget({ databasePath: scope.databasePath, id: result.task.task.taskId });
		const observations = {
			scenario,
			wire,
			tools,
			phase: result.state.phase,
			reason: result.state.reason,
			frozen: !!result.state.preparation?.suite?.frozen,
			receipt: result.state.report?.receipt.status,
			source: readFileSync(join(workspace, file), "utf8"),
			requests: ledger?.requestOutcomes.map(
				({
					requestSequence,
					modelStopReason,
					sawReasoning,
					sawVisibleText,
					outputTokens,
					reasoningTokens,
					visibleTextTokens,
					modelRequestedTools,
					reservationDiagnostics,
				}) => ({
					requestSequence,
					modelStopReason,
					sawReasoning,
					sawVisibleText,
					outputTokens,
					reasoningTokens,
					visibleTextTokens,
					modelRequestedTools,
					reservationDiagnostics,
				}),
			),
			requestsStarted: ledger?.requestsStarted,
			requestsCompleted: ledger?.requestsCompleted,
			reservedTokens: ledger?.reservedTokens,
			reservedCostUsd: ledger?.reservedCostUsd,
		};
		if (process.env.PI_MA45_OUTPUT_EVIDENCE)
			appendFileSync(process.env.PI_MA45_OUTPUT_EVIDENCE, JSON.stringify(observations) + "\n");
		return observations;
	} finally {
		await close(stub.server);
		rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
	}
}

describe.skipIf(!dockerImageAvailable() || !dockerImageAvailable(image))(
	"stage output limits on the provider wire",
	() => {
		it("shares generation, diagnosis and verified repair requests on one durable parent ledger", async () => {
			const seen = await exercise("repair");
			expect(seen.phase, seen.reason).toBe("completed");
			expect(seen.receipt).toBe("passed");
			expect(seen.source).toContain("return value + 1");
			expect(seen.wire.map((r) => r.maxTokens)).toEqual([8192, 6144, 8192, 8192, 3072, 8192, 8192]);
			expect(seen.requests?.map((r) => r.reservationDiagnostics.stage)).toEqual([
				"generation",
				"revision",
				"edit",
				"edit",
				"diagnosis",
				"edit",
				"edit",
			]);
			expect(seen.tools.filter(({ name }) => name === "finish_repair")).toEqual([
				{ role: "code", name: "finish_repair", denied: false },
				{ role: "code", name: "finish_repair", denied: false },
			]);
			expect(seen.wire.map(r => r.jsonMode)).toEqual([{type:"json_object"},{type:"json_object"},undefined,undefined,undefined,undefined,undefined]);
			expect(seen.wire[5].includesFailure).toBe(true);
			expect(seen.requests?.map((r) => r.reservationDiagnostics.outputTokenLimit)).toEqual(
				seen.wire.map((r) => r.maxTokens),
			);
			expect(seen).toMatchObject({
				requestsStarted: 7,
				requestsCompleted: 7,
				reservedTokens: 0,
				reservedCostUsd: 0,
			});
			const generation = seen.requests![0].reservationDiagnostics;
			expect(generation.futureReservedRequests).toBeGreaterThan(0);
			expect(generation.futureReservedTokens).toBeGreaterThan(0);
			expect(generation.futureReservedCostUsd).toBeGreaterThan(0);
			expect(generation.candidateReservedCostUsd + generation.futureReservedCostUsd!).toBeLessThanOrEqual(
				generation.remainingCostHeadroomUsd,
			);
		}, 120000);
		it("reduces the first provider output so the parent can still afford repair and final", async () => {
			const seen = await exercise("cost-headroom");
			const initial = seen.requests![0].reservationDiagnostics;
			expect(initial.outputLimitReduced).toBe(true);
			expect(seen.wire[0].maxTokens).toBe(initial.outputTokenLimit);
			expect(initial.outputTokenLimit).toBeGreaterThan(512);
			expect(initial.outputTokenLimit).toBeLessThan(8192);
			expect(initial.futureReservedRequests).toBe(2);
			expect(initial.candidateReservedCostUsd + initial.futureReservedCostUsd!).toBeLessThanOrEqual(0.012);
		}, 60000);
		it("denies generation before dispatch if the parent has no requests left for the repair and final", async () => {
			const seen = await exercise("request-headroom");
			expect(seen).toMatchObject({
				phase: "paused",
				reason: "GATEWAY_FUTURE_REQUEST_BUDGET",
				wire: [],
				tools: [],
				source,
				frozen: false,
				requestsStarted: 0,
			});
		}, 60000);
		it.each([
			["reasoning", "MA1_OUTPUT_REASONING_EXHAUSTED"],
			["partial-draft", "MA1_OUTPUT_TEST_TRUNCATED"],
			["invalid-json", "MA1_OUTPUT_JSON_INCOMPLETE"],
			["partial-tool", "MA1_OUTPUT_TOOL_INCOMPLETE"],
			["partial-arguments", "MA1_OUTPUT_TOOL_INCOMPLETE"],
		] as const)(
			"stops on %s before executing its output",
			async (scenario, reason) => {
				const seen = await exercise(scenario);
				expect(seen).toMatchObject({
					phase: "paused",
					reason,
					source,
					frozen: scenario === "partial-tool" || scenario === "partial-arguments",
					reservedTokens: 0,
					reservedCostUsd: 0,
				});
				expect(seen.requestsStarted).toBe(scenario === "partial-tool" || scenario === "partial-arguments" ? 2 : 1);
				expect(seen.wire).toHaveLength(seen.requestsStarted!);
				expect(seen.tools.filter((call) => call.name === "edit" && !call.denied)).toEqual([]);
			},
			60000,
		);
	},
);
