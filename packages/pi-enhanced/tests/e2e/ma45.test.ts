import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runMultiLocal, type MultiLocalOptions, type MultiLocalResult } from "../../src/multi-local/coordinator.ts";
import { storedBudget } from "../../benchmarks/real-agent/budget-persistence.ts";
import { createProjectScope } from "../../src/memory/project-scope.ts";
import { createTaskStorageScope, TaskProvider } from "../../src/task-manager/provider.ts";
import { ENHANCED_CONFIG_FILE } from "../../src/shared/config.ts";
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
const source = "def increment(value):\n    return value\n";
const filename = "calc.py";
const goal = "Repair increment(value) to return the argument plus one, including for zero.";
const request = { goal, editFiles: [filename], testSource: "generated", intent: "bug", diagnose: false } as const;
const draft = {
	kind: "draft",
	draft: {
		criteria: [{ id: "addition", text: "Add one even when the value is zero." }],
		cases: [
			{ id: "positive", criterionId: "addition", module: "calc", call: "increment", args: [5], expected: 6 },
			{ id: "zero", criterionId: "addition", module: "calc", call: "increment", args: [0], expected: 1 },
		],
	},
};

async function fixture(settings: { reply?: unknown; correctFirst?: boolean; budget?: number } = {}) {
	const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ma45-worker-"));
	const workspace = join(root, "work"),
		agentDir = join(root, "agent");
	mkdirSync(workspace);
	mkdirSync(agentDir);
	writeFileSync(join(workspace, filename), source);
	writeFileSync(
		join(agentDir, ENHANCED_CONFIG_FILE),
		JSON.stringify({ budget: { tier: "premium", maxRequests: settings.budget ?? 12 } }),
	);
	const wire: Record<string, unknown>[] = [];
	let generators = 0,
		code = 0;
	const stub = await startStubProvider((body, response) => {
		wire.push(body);
		const generation = JSON.stringify((body.messages as unknown[])[0]).includes("preparing a pytest suite");
		let reply: string;
		if (generation) {
			generators++;
			reply =
				settings.reply !== undefined
					? textSse(JSON.stringify(settings.reply), 40, 9)
					: generators === 1
						? toolCallSse("read", { path: filename }, 32, 4)
						: textSse(JSON.stringify(draft), 34, 18);
		} else {
			code++;
			const edit = (oldText: string, newText: string) =>
				toolCallSse("edit", { path: filename, edits: [{ oldText, newText }] }, 35 + code, 8);
			reply =
				code === 1
					? edit("return value", settings.correctFirst ? "return value + 1" : "return value + 2")
					: code === 3
						? edit("return value + 2", "return value + 1")
						: textSse("Patch recorded.", 34, 3);
		}
		response
			.writeHead(200, { "Content-Type": "text/event-stream" })
			.end(reply.replaceAll('"model":"deepseek-flash"', '"model":' + JSON.stringify(body.model)));
	});
	const options: MultiLocalOptions = {
		agentDir,
		sandbox: sandboxConfigForTesting({ workspace, runId: "ma45-" + randomUUID(), containerOwner: randomUUID() }),
		pytest: { image, files: [filename], tests: [] },
		provider: {
			baseUrl: stub.url,
			apiKey: "mock-upstream-key",
			modelId: "deepseek-flash",
			pricing: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2 },
		},
	};
	return {
		root,
		workspace,
		agentDir,
		options,
		wire,
		get generated() {
			return generators;
		},
		get code() {
			return code;
		},
		async dispose() {
			await close(stub.server);
			rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
		},
	};
}

async function processRun(options: MultiLocalOptions, input: unknown, checkpoint?: string) {
	const child: ChildProcess = fork(
		fileURLToPath(new URL("../fixtures/multi-local-child.ts", import.meta.url)),
		[JSON.stringify(options), JSON.stringify(input), ...(checkpoint ? [checkpoint] : [])],
		{ execArgv: ["--experimental-strip-types"], stdio: ["ignore", "ignore", "inherit", "ipc"] },
	);
	const exit = once(child, "exit");
	try {
		const [message] = await Promise.race([
			once(child, "message"),
			exit.then(() => {
				throw Error("MA45_CHILD_EXIT_WITHOUT_REPORT");
			}),
		]);
		const [code] = await exit;
		expect(code).toBe(checkpoint ? 79 : 0);
		return message as { taskId?: string; result?: MultiLocalResult; checkpoint?: string; error?: string };
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill();
	}
}

describe.skipIf(!dockerImageAvailable() || !dockerImageAvailable(image))(
	"generated pytest, actual AgentSessions and Docker",
	() => {
		it.each([null, "draft_saved", "suite_frozen"] as const)(
			"retains a single test artifact across two edits and a process restart (%s)",
			async (restart) => {
				const f = await fixture();
				try {
					let result: MultiLocalResult;
					if (restart) {
						const first = await processRun(f.options, request, restart);
						expect(first, JSON.stringify(first)).toMatchObject({
							checkpoint: restart,
							taskId: expect.any(String),
						});
						expect(f.code).toBe(0);
						const second = await processRun(f.options, { resume: first.taskId });
						expect(second.error).toBeUndefined();
						result = second.result!;
					} else result = await runMultiLocal(f.options, { ...request, editFiles: [filename] });
					expect(result.state.reason, JSON.stringify(result)).toBeUndefined();
					expect(result.task.task.status).toBe("completed");
					expect(f.generated).toBe(2);
					expect(f.code).toBe(4);
					expect(JSON.stringify(f.wire[1])).toContain("def increment(value)");
					expect(JSON.stringify(f.wire[4])).toContain("failedTest");
					expect(readFileSync(join(f.workspace, filename), "utf8")).toContain("return value + 1");
					const db = new TaskProvider(
						createTaskStorageScope(createProjectScope({ cwd: f.workspace, agentDir: f.agentDir }), f.agentDir),
					);
					try {
						const events = db.delegationEvents(result.task.task.taskId);
						expect(events.filter((e) => e.source === "suite_frozen")).toHaveLength(1);
						const ledger = storedBudget({ id: result.task.task.taskId, databasePath: db.scope.databasePath });
						if (process.env.PI_MA45_TEST_EVIDENCE)
							appendFileSync(
								process.env.PI_MA45_TEST_EVIDENCE,
								JSON.stringify({
									scenario: restart ?? "repair",
									taskId: result.task.task.taskId,
									http: f.wire,
									events: events.map((e) => ({ source: e.source, data: e.data })),
									state: result.state,
									ledger,
								}) + "\n",
							);
						expect(ledger).toMatchObject({
							requestsStarted: 6,
							requestsCompleted: 6,
							reservedTokens: 0,
							reservedCostUsd: 0,
						});
					} finally {
						db.close();
					}
				} finally {
					await f.dispose();
				}
			},
			120000,
		);
	},
);
describe.skipIf(!dockerImageAvailable() || !dockerImageAvailable(image))(
	"MA45 controlled acceptance and failure exits",
	() => {
		const approved = "test_calc.py";
		function withTest(f: Awaited<ReturnType<typeof fixture>>, content: string) {
			writeFileSync(join(f.workspace, approved), content);
			f.options.pytest.files.push(approved);
			f.options.pytest.tests = [approved];
		}
		it.each(["provided", "existing"] as const)(
			"uses %s tests and leaves the original file intact",
			async (mode) => {
				const f = await fixture({
					correctFirst: true,
					...(mode === "existing"
						? {
								reply: {
									kind: "covered",
									criteria: [{ id: "addition", text: "zero increments", tests: ["test_calc.py::test_add"] }],
								},
							}
						: {}),
				});
				try {
					const test = "from calc import increment\ndef test_add(): assert increment(0)==1\n";
					withTest(f, test);
					const result = await runMultiLocal(f.options, {
						...request,
						editFiles: [filename],
						testSource: mode,
						...(mode === "provided" ? { target: approved } : {}),
					});
					expect(result.task.task.status, result.state.reason).toBe("completed");
					expect(f.generated).toBe(mode === "existing" ? 1 : 0);
					expect(f.code).toBe(2);
					expect(readFileSync(join(f.workspace, approved), "utf8")).toBe(test);
				} finally {
					await f.dispose();
				}
			},
			60000,
		);
		it("adds generated cases for uncovered behavior and preserves baseline passes", async () => {
			const f = await fixture({ correctFirst: true });
			try {
				const test = "from calc import increment\ndef test_int(): assert isinstance(increment(0), int)\n";
				withTest(f, test);
				const result = await runMultiLocal(f.options, { ...request, editFiles: [filename], testSource: "auto" });
				expect(result.task.task.status, result.state.reason).toBe("completed");
				expect(f.generated).toBe(2);
				expect(f.code).toBe(2);
				expect(result.state.preparation?.generationLimit).toBe(12);
				expect(result.state.report?.receipt).toMatchObject({ passed: 3, failed: 0 });
				expect(readFileSync(join(f.workspace, approved), "utf8")).toBe(test);
			} finally {
				await f.dispose();
			}
		}, 60000);
		it.each(["existing", "provided"] as const)(
			"fails before model calls for missing %s verification",
			async (mode) => {
				const f = await fixture();
				try {
					await expect(
						runMultiLocal(f.options, {
							...request,
							editFiles: [filename],
							testSource: mode,
							...(mode === "provided" ? { target: "missing.py" } : {}),
						}),
					).rejects.toThrow();
					expect(f.wire).toHaveLength(0);
				} finally {
					await f.dispose();
				}
			},
		);
		it.each([
			{ label: "vacuous draft", reply: { kind: "draft", draft: { criteria: [], cases: [] } }, attempts: 2 },
			{
				label: "invalid import",
				reply: {
					...draft,
					draft: { ...draft.draft, cases: [{ ...draft.draft.cases[0], call: "missing_export" }] },
				},
				attempts: 2,
			},
			{
				label: "ambiguous requirement",
				reply: { kind: "clarification", question: "Should negative values wrap?" },
				attempts: 1,
			},
		])(
			"stops for $label before any code delegation",
			async ({ reply, attempts }) => {
				const f = await fixture({ reply });
				try {
					const result = await runMultiLocal(f.options, { ...request, editFiles: [filename] });
					expect(result.task.task.status).not.toBe("completed");
					expect(f.generated).toBe(attempts);
					expect(f.code).toBe(0);
					expect(readFileSync(join(f.workspace, filename), "utf8")).toBe(source);
				} finally {
					await f.dispose();
				}
			},
			60000,
		);
		it("preserves repair and handoff requests when the parent budget cannot cover generation", async () => {
			const f = await fixture({ budget: 2 });
			try {
				const result = await runMultiLocal(f.options, { ...request, editFiles: [filename] });
				expect(result.task.task.status).not.toBe("completed");
				expect(result.state.reason).toBe("GATEWAY_FUTURE_REQUEST_BUDGET");
				expect(f.wire).toHaveLength(0);
				expect(f.code).toBe(0);
			} finally {
				await f.dispose();
			}
		}, 60000);
		it("rejects a frozen-file substitution across process recovery", async () => {
			const f = await fixture();
			try {
				const first = await processRun(f.options, request, "suite_frozen");
				expect(first.taskId).toBeTruthy();
				writeFileSync(
					join(f.workspace, "pi_task_" + first.taskId, "test_generated_1.py"),
					"def test_empty(): assert True\n",
				);
				const resumed = await processRun(f.options, { resume: first.taskId });
				expect(resumed.error ?? resumed.result?.state.reason).toMatch(/(?:MA4|MA1)_/u);
				expect(f.generated).toBe(2);
				expect(f.code).toBe(0);
			} finally {
				await f.dispose();
			}
		}, 60000);
		it.each([true, false])("checks the confirmed Pro repair under the frozen or dynamic output budget (frozen=%s)", async (frozen) => {
			const f = await fixture();
			const confirmations: string[] = [];
			try {
				const result = await runMultiLocal(
					{
						...f.options,
						...(frozen && {frozenTokenBudget: true as const}),
						upgrade: {
							model: {
								modelId: "deepseek-v4-pro",
								contextWindow: 128000,
								maxOutputTokens: 512,
								supportsTools: true,
								pricing: { inputUsdPerMillion: 1.8, outputUsdPerMillion: 5 },
							},
							confirm: async (reason) => {
								confirmations.push(reason);
								return true;
							},
						},
					},
					{ ...request, editFiles: [filename] },
				);
				if (!frozen) {
					expect(result.state.reason).toBe("GATEWAY_FUTURE_COST_BUDGET");
					expect(f.wire.some(request => request.model === "deepseek-v4-pro")).toBe(false);
					return;
				}
				expect(result.task.task.status, result.state.reason).toBe("completed");
				expect(confirmations).toEqual(["last_verification_opportunity"]);
				expect(f.wire.map((r) => r.model)).toEqual([
					"deepseek-flash",
					"deepseek-flash",
					"deepseek-flash",
					"deepseek-flash",
					"deepseek-v4-pro",
					"deepseek-v4-pro",
				]);
				expect(JSON.stringify(f.wire[4])).toContain("failedTest");
			} finally {
				await f.dispose();
			}
		}, 60000);
	},
);
describe.skipIf(!dockerImageAvailable() || !dockerImageAvailable(image))("MA45 real pytest oracles", () => {
	it("refuses a collection syntax error before any production edit", async () => {
		const f = await fixture();
		try {
			const path = "test_invalid.py";
			writeFileSync(join(f.workspace, path), "def test_invalid(:\n");
			f.options.pytest.files.push(path);
			f.options.pytest.tests.push(path);
			const result = await runMultiLocal(f.options, {
				...request,
				editFiles: [filename],
				testSource: "provided",
				target: path,
			});
			expect(result.task.task.status).not.toBe("completed");
			expect(f.code).toBe(0);
			expect(f.generated).toBe(0);
		} finally {
			await f.dispose();
		}
	}, 60000);
	it("accepts coverage of existing behavior without modifying source or manufacturing a baseline failure", async () => {
		const f = await fixture({
			reply: { ...draft, draft: { ...draft.draft, cases: [{ ...draft.draft.cases[0], expected: 5 }] } },
		});
		try {
			const result = await runMultiLocal(f.options, {
				...request,
				goal: "Verify increment currently returns 5 at input 5.",
				intent: "coverage",
				editFiles: [filename],
			});
			expect(result.task.task.status, result.state.reason).toBe("completed");
			expect(f.code).toBe(0);
			expect(readFileSync(join(f.workspace, filename), "utf8")).toBe(source);
		} finally {
			await f.dispose();
		}
	}, 60000);
	it("preserves a known unrelated assertion failure in the final receipt", async () => {
		const f = await fixture({ correctFirst: true });
		try {
			const path = "test_legacy.py",
				body = "from capacity import size\ndef test_legacy(): assert size() == 2\n";
			writeFileSync(join(f.workspace, "capacity.py"), "def size(): return 1\n");
			f.options.pytest.files.push("capacity.py");
			writeFileSync(join(f.workspace, path), body);
			f.options.pytest.files.push(path);
			f.options.pytest.tests.push(path);
			const result = await runMultiLocal(f.options, { ...request, editFiles: [filename] });
			expect(result.state.reason).toBe("MA5_PREEXISTING_FAILURES");
			expect(result.task.task.status).toBe("paused");
			expect(f.code).toBe(2);
			expect(result.state.report?.receipt.failed).toBe(1);
			expect(result.state.report?.receipt.passed).toBe(2);
			expect(readFileSync(join(f.workspace, path), "utf8")).toBe(body);
		} finally {
			await f.dispose();
		}
	}, 60000);
});
