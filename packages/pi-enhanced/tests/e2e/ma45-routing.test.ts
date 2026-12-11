import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
	readdirSync,
	realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runMultiLocal, type MultiLocalOptions } from "../../src/multi-local/coordinator.ts";
import { ENHANCED_CONFIG_FILE } from "../../src/shared/config.ts";
import { TaskProvider, createTaskStorageScope } from "../../src/task-manager/provider.ts";
import { createProjectScope } from "../../src/memory/project-scope.ts";
import { storedBudget } from "../../benchmarks/real-agent/budget-persistence.ts";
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
const generated = {
	kind: "draft",
	draft: {
		criteria: [{ id: "increment", text: "advance(5) must return 6" }],
		cases: [{ id: "positive", criterionId: "increment", module: "counter", call: "advance", args: [5], expected: 6 }],
	},
};
const flash = "deepseek-flash",
	pro = "deepseek-v4-pro";
const strong = {
	modelId: pro,
	contextWindow: 128_000,
	maxOutputTokens: 4096,
	supportsTools: true as const,
	pricing: { inputUsdPerMillion: 1.5, outputUsdPerMillion: 5 },
};
const initial = "def advance(value):\n    return value\n";
const workspaceFile = "counter.py";
describe.skipIf(!dockerImageAvailable() || !dockerImageAvailable(image))(
	"MA-5 single parent ledger / coordinator model switch",
	() => {
		it.each(["approved", "improved", "requests", "stale-source", "changed-suite"] as const)(
			"checks actual model requests and frozen receipts: %s",
			async (scenario) => {
				const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ma45-route-")),
					workspace = join(root, "workspace"),
					agentDir = join(root, "agent");
				mkdirSync(workspace);
				mkdirSync(agentDir);
				const source = join(workspace, workspaceFile);
				writeFileSync(source, initial);
				writeFileSync(
					join(agentDir, ENHANCED_CONFIG_FILE),
					JSON.stringify({
						budget: {
							tier: "premium",
							maxTotalCostUsd: 0.2,
							maxRequests: scenario === "requests" ? 5 : 12,
							maxOutputTokensPerRequest: 1024,
							timeoutMs: 180000,
						},
					}),
				);
				const wire: Record<string, unknown>[] = [];
				const stub = await startStubProvider((body, response) => {
					wire.push(body);
					const id = wire.length,
						model = String(body.model);
					const edit = (oldText: string, newText: string) =>
						toolCallSse("edit", { path: workspaceFile, edits: [{ oldText, newText }] }, 100 + id, 10);
					const partial = scenario === "improved" ? "return value + (1 if value < 0 else 0)" : "return value + 0";
					const draft = structuredClone(generated);
					if (scenario === "improved")
						draft.draft.cases.push({
							id: "negative",
							criterionId: "increment",
							module: "counter",
							call: "advance",
							args: [-1],
							expected: 0,
						});
					const content =
						id === 1
							? textSse(JSON.stringify(draft), 101, 15)
							: id === 2
								? edit("return value", partial)
								: id === 4 && (model === pro || scenario === "improved")
									? edit(partial, "return value + 1")
									: textSse("The authorized edit has finished.", 100 + id, 10);
					response
						.writeHead(200, { "Content-Type": "text/event-stream" })
						.end(content.replaceAll('"model":"deepseek-flash"', '"model":' + JSON.stringify(model)));
				});
				const reasons: string[] = [];
				try {
					const options: MultiLocalOptions = {
						agentDir,
						provider: {
							baseUrl: stub.url,
							apiKey: "mock-upstream-key",
							modelId: flash,
							pricing: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2 },
						},
						sandbox: sandboxConfigForTesting({
							workspace,
							runId: "ma45-" + randomUUID(),
							containerOwner: randomUUID(),
						}),
						generationRequests: 2,
						pytest: { image, files: [workspaceFile], tests: [] },
						upgrade: {
							model: strong,
							confirm: async (reason) => {
								reasons.push(reason);
								if (scenario === "stale-source")
									writeFileSync(source, initial + "# concurrent source change\n");
								if (scenario === "changed-suite") {
									const dir = join(
										workspace,
										readdirSync(workspace).find((name) => name.startsWith("pi_task_"))!,
									);
									const artifact = readdirSync(dir).find((name) => name.endsWith(".py"))!;
									writeFileSync(join(dir, artifact), "def test_replaced(): assert True\n");
								}
								return true;
							},
						},
					};
					const result = await runMultiLocal(options, {
						goal: "Make advance(value) return the integer plus one.",
						editFiles: [workspaceFile],
						testSource: "generated",
						intent: "bug",
						diagnose: false,
					});
					const scope = createTaskStorageScope(createProjectScope({ cwd: workspace, agentDir }), agentDir);
					const db = new TaskProvider(scope);
					try {
						const events = db.delegationEvents(result.task.task.taskId);
						const state = result.state,
							ledger = storedBudget({ databasePath: scope.databasePath, id: result.task.task.taskId });
						expect(ledger?.requestOutcomes.map((call) => call.modelId)).toEqual(wire.map((body) => body.model));
						expect(ledger?.reservedTokens).toBe(0);
						const diag = JSON.stringify({
							phase: state.phase,
							reason: state.reason,
							wire: wire.map((body) => body.model),
							events: events.map((e) => e.source),
							reasons,
						});
						if (process.env.PI_MA45_TRACE)
							appendFileSync(
								process.env.PI_MA45_TRACE,
								JSON.stringify({
									scenario,
									taskId: result.task.task.taskId,
									wire,
									receipts: events.filter((e) => e.source === "pytest_receipt").map((e) => e.data),
									ledger,
									route: state.route,
									phase: state.phase,
									reason: state.reason,
									reasons,
								}) + "\n",
							);
						if (scenario === "approved" || scenario === "improved") {
							expect(state.phase, diag).toBe("completed");
							expect(reasons).toEqual(scenario === "approved" ? ["last_verification_opportunity"] : []);
							expect(wire.map((x) => x.model)).toEqual(
								scenario === "approved" ? [flash, flash, flash, pro, pro] : Array(5).fill(flash),
							);
							expect(state.route?.reason).toBe(
								scenario === "approved" ? "last_verification_opportunity" : "repair_improved",
							);
							expect(JSON.stringify(wire[3]?.messages)).toContain("failedTest");
							expect(JSON.stringify(wire[3]?.messages)).toContain("test_positive");
							expect(state.preparation?.suite?.frozen).toBe(true);
							expect(state.report?.receipt.status).toBe("passed");
							expect(state.report?.workspaceRevision).toBe(state.revision);
							expect(readFileSync(source, "utf8")).toContain("return value + 1");
						} else {
							expect(state.phase, diag).not.toBe("completed");
							expect(
								wire.map((x) => x.model),
								diag,
							).toEqual([flash, flash, flash]);
							expect(state.report?.receipt.status).not.toBe("passed");
							if (scenario === "requests") {
								expect(reasons).toEqual([]);
								expect(state.reason).toMatch(/BUDGET_REQUESTS/);
							} else {
								expect(reasons, diag).toEqual(["last_verification_opportunity"]);
								expect(state.reason).toMatch(/STALE|FROZEN|HASH|CHANGED/);
							}
						}
					} finally {
						db.close();
					}
				} finally {
					await close(stub.server);
					rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
				}
			},
			90_000,
		);
	},
);
