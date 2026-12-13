import { fork } from "node:child_process";
import { once } from "node:events";
import { readdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createHarness, createTestUiContext } from "../../../coding-agent/test/suite/harness.ts";
import taskManager from "../../extensions/task-manager.ts";
import { createTaskStorageScope, TaskProvider } from "../../src/task-manager/provider.ts";
import { createProjectScope } from "../../src/memory/project-scope.ts";
import { expect, it, vi } from "vitest";
import { startStubProvider, close, textSse, toolCallSse, toolCallsSse } from "../fixtures/runner-support.ts";
import { storedBudgetSnapshot } from "../../src/shared/budget-persistence.ts";
import { inspectProduct, runProductTask } from "../../src/task-manager/product.ts";

const image = process.env.PI_TEST_PYTEST_IMAGE;
it
	.skipIf(!image)
	.each([
		"cli",
		"cli-feature",
		"cli-replan",
		"cli-retry",
		"cli-review-budget",
		"cli-review-overflow",
		"cli-shared-budget",
		"replan-crash",
		"replan-fail",
		"replan-budget",
		"replan-cancel",
		"replan-timeout",
		"replan-switch",
		"direct",
		"truncated-edit",
		"truncated-test",
		"truncated-twice",
		"truncated-cancel",
		"preparation-budget",
		"preparation-tokens",
		"revision",
		"source-policy",
		"source-overflow",
		"case-limit",
		"supplement",
		"partial",
		"missing-write",
		"unknown-write",
		"budget",
		"cancel",
		"no-image",
		"no-docker",
		"tamper",
		"resume",
		"crash",
		"feature",
		"reuse",
		"discovery",
		"delivery-drift",
		"custom-policy",
		"regression",
		"stale-plan",
	] as const)(
	"product %s: freezes direct pytest, repairs and verifies on one ledger",
	async (mode) => {
		const parent = mkdtempSync(join(tmpdir(), "task-product-"));
		const root = join(parent, "project");
		mkdirSync(root);
		const agentDir = join(parent, "agent");
		const cli = mode.startsWith("cli");
		const feature = mode === "feature" || mode === "cli-feature";
		const replan = mode.includes("replan");
		const longReview = mode === "cli-review-budget" || mode === "cli-review-overflow";
		const shared = mode === "cli-shared-budget";
		const retry = mode === "cli-retry" || mode === "unknown-write" || longReview || shared;
		mkdirSync(agentDir);
		writeFileSync(
			join(agentDir, "pi-enhanced.json"),
			JSON.stringify({
				modules: { "task-manager": { mode: "v2", modelPlanTool: true, ...(shared && { multiAgentTokenBudget: true }) } },
				budget: {
					tier: cli && !replan && !retry ? "standard" : "premium",
					...(mode.startsWith("truncated-") && { maxOutputTokensPerRequest: 2048 }),
					maxRequests: mode === "budget" ? 2 : mode === "replan-budget" ? 5 : mode === "case-limit" ? 14 : 8,
					...(mode === "preparation-budget" && { maxRequests: 4 }),
					...(mode === "preparation-tokens" && { tier: "economy" }),
				},
			}),
		);
		const original = replan
			? "def parse(n):\n    return abs(n)\n\ndef add_one(n):\n    return parse(n) + 1\n"
			: "def add_one(n):\n    return n\n";
		const twoSteps = mode === "regression" || mode === "stale-plan";
		const initial = twoSteps ? original.replace("return n", "return n + 1") : original;
		if (feature) writeFileSync(join(root, "README.md"), "# Calculator\n");
		else writeFileSync(join(root, "calc.py"), initial);
		const source =
			"import pytest\nfrom calc import add_one\n@pytest.mark.parametrize('n,y', [(1,2),(-1,0)])\ndef test_increment(n,y):\n    assert add_one(n)==y\n";
		const reuse = mode === "reuse" || mode === "discovery";
		if (mode === "custom-policy") writeFileSync(join(root, "pytest.ini"), "[pytest]\npython_files = calc*.py\n");
		const existing =
			mode === "supplement"
				? "from calc import add_one\ndef test_existing(): assert add_one(1)>0\n"
				: mode === "partial"
					? "from calc import add_one\ndef test_add(): assert add_one(1)==2\n"
					: "from calc import add_one\ndef test_add(): assert add_one(1)==2\ndef test_negative(): assert add_one(-1)==0\n";
		if (reuse || mode === "supplement" || mode === "partial") writeFileSync(join(root, "test_calc.py"), existing);
		const workspaces = new Set<string>();
		const file = feature ? "new.py" : "calc.py";
		let workspace = "";
		let sequence = 0,
			testing = 0;
		const wire: string[] = [];
		let initialTools = "";
		const toolBytes: number[] = [];
		const stub = await startStubProvider((body, response) => {
			const index = ++sequence;
			if (cli && index === 1) initialTools = JSON.stringify(body.tools);
			if (cli) toolBytes.push(body.tools ? Buffer.byteLength(JSON.stringify(body.tools)) : 0);
			wire.push(JSON.stringify(body.messages));
			const call = (name: string, args: Record<string, unknown>) => toolCallSse(name, args, index + 40, 12);
			const generation = JSON.stringify((body.messages as unknown[])[0]).includes("preparing a pytest suite");
			if (generation) testing++;
			const n = index - testing - (mode === "truncated-edit" && index > 4 ? 1 : 0);
			if (mode === "truncated-edit" && index === 4) {
				const broken = toolCallsSse([
					{ name: "edit", args: { path: file, edits: [{ oldText: "return n", newText: "return 999" }] } },
					{ name: "edit", args: { path: "unfinished" } },
				], 72, 2048, true)
					.replace(JSON.stringify(JSON.stringify({ path: "unfinished" })), JSON.stringify('{"path":"unfin'))
					.replace('"finish_reason":"tool_calls"', '"finish_reason":"length"');
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(broken);
				return;
			}
			if (generation && (mode === "truncated-twice" || mode === "truncated-cancel" || (mode === "truncated-test" && testing === 1))) {
				const draft = textSse("```python\ndef test_cut(", 51, 2048).replace('"finish_reason":"stop"', '"finish_reason":"length"');
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(draft);
				return;
			}
			if (generation && mode === "case-limit") {
				const count = testing === 2 ? 17 : 16;
				const cases = (sign: number) =>
					Array.from({ length: count }, (_, i) => {
						const value = sign * (i + 1);
						return [value, value + 1];
					});
				const draft = "import pytest\nfrom calc import add_one\n" +
					[1, -1].map((sign, i) =>
						`@pytest.mark.parametrize("n,y", ${JSON.stringify(cases(sign))})\n` +
						`def test_increment_${i}(n,y): assert add_one(n)==y\n`,
					).join("");
				const reply = testing % 2
					? call("read", { path: "calc.py" })
					: textSse("```python\n" + draft + "```", 90, 300);
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(reply);
				return;
			}
			if (replan || retry) {
				const send = (s: string) => response.writeHead(200, { "Content-Type": "text/event-stream" }).end(s);
				const batch = (...calls: { name: string; args: Record<string, unknown> }[]) =>
					toolCallsSse(calls, longReview ? 7998 + n : index + 40, 12, true);
				const tests = { name: "run_tests", args: {} };
				const edit = (oldText: string, newText: string) => ({
					name: "edit",
					args: { path: file, edits: [{ oldText, newText }] },
				});
				if (generation)
					return void send(
						textSse(
							"```python\n" +
								(testing === 1
									? source
									: "from calc import parse\ndef test_signed():\n    assert parse(-3) == -3\n") +
								"```",
							longReview ? 3321 : 54,
							15,
						),
					);
				const messages = (body.messages as { content?: string | { text?: string }[] }[]).map((m) =>
					typeof m.content === "string" ? m.content : (m.content?.map((c) => c.text).join("") ?? ""),
				);
				const latest = messages.at(-1) ?? "";
				if (n === 1)
					return void send(
						batch(
							{
								name: "enhanced_task_plan_update",
								args: {
									change: {
										action: "create",
										goal: "Fix signed increments",
										steps: [
											{
												id: "increment",
												title: "Fix increment",
												expectedOutcome: "Return the signed input plus one",
												verification: "pytest",
											},
										],
									},
								},
							},
							tests,
						),
					);
				if (retry) {
					if (n === 2 && latest.includes('"status":"failed"'))
						return void send(batch(edit("return n", "return n + 2"), tests));
					if (n === 3 && latest.includes('"status":"failed"'))
						return void send(batch(edit("return n + 2", "return n + 1"), tests));
				} else {
					if (n === 2 && latest.includes('"status":"failed"'))
						return void send(batch(...[1, 2, 3].map(() => ({ name: "read", args: { path: file } }))));
					if (n === 3) {
						const notice = messages.findLast((m) => m.includes('"state":"replan_requested"'));
						if (notice) {
							const p = JSON.parse(notice);
							return void send(
								batch(
									{
										name: "enhanced_task_plan_update",
										args: {
											change: {
												action: "replan",
												taskId: p.taskId,
												revision: p.revision,
												planRevision: p.planRevision,
												blockedStepId: p.currentStepId,
												reason: "parse loses the sign",
												steps: [
													{
														id: "parser",
														title: "Repair parse",
														expectedOutcome: "Preserve negative integers",
														verification: "pytest",
													},
												],
											},
										},
									},
									tests,
								),
							);
						}
					}
					if (n === 4 && mode === "replan-switch") return void send(call("run_tests", {}));
					if (n === 4 && (latest.includes('"status":"failed"') || mode === "replan-crash"))
						return void send(
							batch(edit("return abs(n)", mode === "replan-fail" ? "return 0" : "return n"), tests),
						);
					if (n === 5 && mode !== "replan-fail") return void send(call("run_tests", {}));
				}
				return void send(textSse("Review recorded results", 60, 5));
			}
			if (mode === "delivery-drift" && n === 5) writeFileSync(join(workspace, "calc.py"), original);
			// Only the provider simulates decisions. No plan, target, solution or test is installed in the project.
			if (cli) {
				const messages = (body.messages as { role: string; content: string | { text: string }[] }[]).map((m) => ({
					role: m.role,
					content: typeof m.content === "string" ? m.content : (m.content ?? []).map((x) => x.text).join(""),
				}));
				const request =
					messages.find((m) => m.role === "user" && m.content.includes("Approved editable files:"))?.content ?? "";
				const latest = messages.at(-1)!.content;
				const send = (s: string) => response.writeHead(200, { "Content-Type": "text/event-stream" }).end(s);
				const target = /Approved editable files: \["(\w+\.py)"\]/.exec(request)?.[1];
				if (generation) {
					const module = /\b(calc|new)\.py\b/.exec(JSON.stringify(messages))?.[1];
					return void send(textSse("```python\n" + source.replace("from calc", "from " + module) + "```", 51, 12));
				}
				if (!target) return void send(textSse("No editable file", 50, 4));
				const newModule = request.includes("Intent: feature");
				if (!messages.some((m) => m.role === "tool")) return void send(call("read", { path: target }));
				if (latest.includes("def add_one") || latest.includes("# Implement here")) {
					const goal = request.split("\n")[0]!;
					return void send(
						call("enhanced_task_plan_update", {
							change: {
								action: "create",
								goal,
								steps: [
									{
										id: "implement",
										title: (newModule ? "Create " : "Repair ") + target,
										expectedOutcome: goal,
										verification: "pytest",
										timing: newModule ? "after" : "before",
									},
								],
							},
						}),
					);
				}
				if (latest.includes('"status":"failed"') || (newModule && latest.includes("prepare_pytest"))) {
					const before = newModule ? "# Implement here" : "return n";
					const after = newModule ? "def add_one(n): return n + 1" : "return n + 1";
					return void send(call("edit", { path: target, edits: [{ oldText: before, newText: after }] }));
				}
				if (latest.includes("prepare_pytest") || latest.includes("edit completed"))
					return void send(call("run_tests", {}));
				return void send(textSse("Review recorded results", 65, 4));
			}
			const edit = (oldText: string, newText: string) => call("edit", { path: file, edits: [{ oldText, newText }] });
			const code = feature ? source.replace("from calc", "from new") : source;
			if (mode === "stale-plan" && !generation && n >= 3) {
				let result = textSse("Pause", 60, 5);
				if (n === 3)
					result = toolCallsSse(
						[1, 2, 3].map(() => ({ name: "read", args: { path: file } })),
						44,
						10,
						true,
					);
				if (n === 4) {
					const messages = (body.messages as { content?: string | { text?: string }[] }[]).map((m) =>
						typeof m.content === "string" ? m.content : (m.content?.map((c) => c.text).join("") ?? ""),
					);
					const notice = messages.findLast((m) => m.includes('"state":"replan_requested"'));
					if (notice) {
						const p = JSON.parse(notice);
						result = call("enhanced_task_plan_update", {
							change: {
								action: "replan",
								taskId: p.taskId,
								revision: p.revision,
								planRevision: p.planRevision,
								blockedStepId: p.currentStepId,
								reason: "Need to review the additional boundary",
								steps: [
									{
										id: "review",
										title: "Review",
										expectedOutcome: "Inspect boundaries",
										verification: "none",
									},
								],
							},
						});
					}
				}
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(result);
				return;
			}
			if (generation && (mode === "source-overflow" || (mode === "source-policy" && testing === 1))) {
				const rows = (sign: number) => Array.from({ length: 17 }, (_, i) => [sign * i, sign * i + 1]);
				const rejected = (testing === 1 ? "import os\n" : "") + "import pytest\nfrom calc import add_one\n" +
					[1, 2].map((i) =>
						`@pytest.mark.parametrize("n,y", ${JSON.stringify(rows(i === 1 ? 1 : -1))})\n` +
						`def test_group_${i}(n,y): assert add_one(n)==y\n`,
					).join("") +
					(testing === 1 ? "def test_bad():\n    n = copy.deepcopy(1)\n    assert add_one(n)==2\n" : "");
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(textSse("```python\n" + rejected + "```", 51, 300));
				return;
			}
			const answer = generation
				? textSse(
						"```python\n" +
							(mode === "revision" && testing === 1
								? "def test_invalid(: pass\n"
								: testing === 1 || mode === "revision" || mode === "source-policy" || mode === "truncated-test"
									? code
									: "from calc import add_one\ndef test_other(): assert add_one(2)==3\n") +
							"```",
						51,
						12,
					)
				: n === 1
					? call("enhanced_task_plan_update", {
							change: {
								action: "create",
								goal: "Add one",
								steps: [
									{
										id: "fix",
										title: "Fix calc",
										expectedOutcome: "Increment by one",
										verification: "pytest",
										...(feature || mode === "custom-policy" ? { timing: "after" } : {}),
									},
									...(twoSteps
										? [
												{
													id: "later",
													title: "Check another value",
													expectedOutcome: "Increment two",
													verification: "pytest",
													timing: "after",
													dependsOn: ["fix"],
												},
											]
										: []),
								],
							},
						})
					: mode === "custom-policy"
						? n === 2
							? edit("return n", "return 0")
							: textSse("Stop", 65, 4)
						: feature
							? n === 2
								? call("run_tests", {})
								: n === 3
									? edit("# Implement here", "def add_one(n): return n + 1")
									: n === 4
										? call("run_tests", {})
										: textSse("Done", 65, 4)
							: mode === "regression"
								? n === 2 || n === 4
									? call("run_tests", {})
									: n === 3
										? edit("return n + 1", "return 3")
										: textSse("Regression", 65, 4)
								: n === 2
									? call("run_tests", {})
									: (mode === "resume" || mode === "tamper") && (n === 3 || n === 4)
										? textSse("Pause", 50 + n, 4)
										: n === (mode === "resume" ? 5 : 3)
											? edit("return n", "return n + 1")
											: n === (mode === "resume" ? 6 : 4)
												? call("run_tests", {})
												: textSse("Verified increment", 64, 8);
			response.writeHead(200, { "Content-Type": "text/event-stream" }).end(answer);
		});
		try {
			const controller = new AbortController();
			const progress: string[] = [];
			const options = {
				signal: controller.signal,
				onProgress(message: string) {
					progress.push(message);
					if (mode === "truncated-cancel" && message.includes("截断")) controller.abort();
					if (!workspace) {
						const id = /[a-f0-9-]{36}/.exec(message)?.[0];
						if (id)
							workspace = JSON.parse(
								readFileSync(join(agentDir, "pi-enhanced", "product", id, "session.json"), "utf8"),
							).workspace;
					}
					if (workspace) workspaces.add(workspace);
					if (mode === "cancel" && message.includes("pi_task_")) controller.abort();
					if (message.startsWith("测试已冻结") && (testing === 2 || mode === "replan-switch")) {
						if (mode === "replan-cancel" || mode === "replan-switch") controller.abort();
						if (mode === "replan-timeout") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3600000);
					}
				},
				cwd: root,
				agentDir,
				goal: replan
					? "Fix add_one for positive and negative integers. parse must preserve the input sign."
					: "Make add_one add one for positive and negative integers.",
				editFiles: [file],
				files:
					mode === "custom-policy"
						? ["calc.py", "pytest.ini"]
						: feature
							? []
							: reuse || mode === "supplement" || mode === "partial"
								? ["calc.py", "test_calc.py"]
								: ["calc.py"],
				newFiles: feature ? [file] : [],
				targets: mode === "reuse" ? ["test_calc.py"] : [],
				intent: feature || mode === "custom-policy" || twoSteps ? ("feature" as const) : ("bug" as const),
				image: mode === "no-image" ? "sha256:" + "0".repeat(64) : image!,
				provider: { baseUrl: stub.url, apiKey: "mock-upstream-key" },
				trusted: true,
			};
			if (cli) {
				vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
				const harness = await createHarness({
					cwd: root,
					extensionFactories: [taskManager],
				});
				const runner = harness.session.extensionRunner;
				try {
					const notices: string[] = [];
					let approved = false;
					const ui = createTestUiContext({
						notify: (m) => {
							notices.push(m);
						},
						confirm: async (_title, message) => {
							if (shared) expect(message).toMatch(/"maxTotalTokens":\s*100000/);
							return approved;
						},
					});
					harness.settingsManager.setProjectTrusted(true);
					await harness.session.bindExtensions({ mode: "tui", uiContext: ui });
					expect(runner.createCommandContext().hasUI).toBe(true);
					vi.stubEnv("PI_ENHANCED_MA1_LOCAL_URL", stub.url);
					vi.stubEnv("PI_ENHANCED_MA1_LOCAL_KEY", options.provider.apiKey);
					expect(runner.getCommand("enhanced-task-run")).toBeDefined();
					const command =
						"/enhanced-task-run " +
						JSON.stringify({
							goal:
								options.goal +
								(longReview ? " 验收示例：" + "输入零应当返回一。".repeat(mode === "cli-review-overflow" ? 250 : 220) : ""),
							files: options.files,
							editFiles: options.editFiles,
							newFiles: options.newFiles,
							intent: options.intent,
						});
					await harness.session.prompt(command);
					expect(sequence).toBe(0);
					approved = true;
					await harness.session.prompt(command);
					expect(notices.at(-1), JSON.stringify(notices)).toContain('"workspace"');
					const summary = JSON.parse(notices.at(-1)!);
					workspaces.add(summary.workspace);
					if (replan || retry) {
						const scope = createTaskStorageScope(
							createProjectScope({ cwd: summary.workspace, agentDir }),
							agentDir,
						);
						const db = new TaskProvider(scope);
						try {
							const task = db.get(summary.taskId)!;
							const events = db.modelPlanEvents(summary.taskId);
							const receipts = task.evidence.filter((e) => e.pytest);
							const ledger = storedBudgetSnapshot({ databasePath: scope.databasePath, id: summary.taskId })!;
							if (mode === "cli-review-overflow") {
								expect(summary).toMatchObject({ status: "budget_exhausted", blocked: "GATEWAY_TOKEN_BUDGET" });
								expect(task.steps[0]).toMatchObject({ status: "completed", verificationStatus: "passed" });
								expect(sequence).toBe(4);
								expect(ledger.status.denials).toMatchObject([
									{ upstreamForwarded: false, reservationDiagnostics: { stage: "final", remainingTokenHeadroom: 22_628 } },
								]);
								return;
							}
							expect(summary.status, JSON.stringify([ledger.status.denials, notices, wire.map((s) => s.slice(-290))])).toBe(
								"completed",
							);
							expect(initialTools).toContain("enhanced_task_plan_update");
							expect(toolBytes.at(-1)).toBe(0);
							expect(wire.at(-1)).toContain("Host evidence");
							expect(wire.at(-1)).toContain("Approved editable files");
							expect(wire.at(-1)).toContain("run_tests");
							expect(ledger.status.requestsStarted).toBe(sequence);
							expect(ledger.status.requestsStarted).toBeLessThanOrEqual(8);
							expect(ledger.status.actualTotalTokens).toBe(summary.tokens);
							if (shared) {
								expect(ledger.status.limits).toMatchObject({ maxTotalTokens: 100_000, maxRequests: 8, maxTotalCostUsd: 0.03 });
								const gen = ledger.status.requestOutcomes.find((o) => o.reservationDiagnostics.stage === "generation");
								expect(gen?.reservationDiagnostics).toMatchObject({
									futureReservedRequests: 2, futureReservedTokens: 17_024, inputSafetyMarginTokens: 4096,
								});
							}
							if (longReview) {
								// Same remaining headroom as the real checkout task before its final review.
								const review = ledger.status.requestOutcomes.at(-1)!.reservationDiagnostics;
								expect(review.stage).toBe("final");
								expect(review.minimumOutputTokens).toBe(128);
								expect(review.outputTokenLimit).toBeLessThanOrEqual(512);
								expect(ledger.status.requestOutcomes[0]!.reservationDiagnostics.stage).toBe("edit");
								expect(review.remainingTokenHeadroom).toBe(22_628);
								expect(review.inputSafetyMarginTokens).toBe(4096);
								expect(review.candidateReservedTokens).toBeLessThanOrEqual(22_628);
								expect(review.candidateReservedTokens + toolBytes[0]!).toBeGreaterThan(22_628);
							}
							expect(task.task.status).toBe("completed");
							expect(
								task.steps.every((s) => s.status === "completed" && s.verificationStatus === "passed"),
							).toBe(true);
							expect(summary.tests[0].baseline).toBe("failed");
							expect(db.verifyConsistency(summary.taskId)).toBe(true);
							if (replan) {
								expect(testing).toBe(2);
								expect(task.task.planRevision).toBe(3);
								expect(events.filter((e) => e.type === "v2_replan")).toHaveLength(1);
								expect(task.steps[0]!.dependsOn).toEqual([task.steps[1]!.stepId]);
								expect(receipts.map((e) => [e.stepId, e.pytest!.passed])).toEqual([
									[task.steps[1]!.stepId, 1],
									[task.steps[1]!.stepId, 1],
									[task.steps[0]!.stepId, 2],
								]);
								expect(receipts[1]!.sourceRef).toBe("host:regression");
								expect(task.steps[0]!.validation).toMatchObject({
									suiteId: summary.tests[0].id,
									planRevision: 3,
								});
								expect(readFileSync(join(summary.workspace, file), "utf8")).toContain("return parse(n) + 1");
							} else {
								expect(receipts.map((e) => e.pytest!.status)).toEqual(["failed", "passed"]);
								expect(
									db
										.getAttempts(summary.taskId)
										.filter((a) => a.toolName === "edit" && a.state === "succeeded"),
								).toHaveLength(2);
							}
							const beforeQuery = sequence;
							const caller = harness.session.sessionManager;
							const origin = createProjectScope({ cwd: root, agentDir });
							expect(inspectProduct(agentDir, summary.taskId, origin.projectId, "other", [])).toBeNull();
							expect(inspectProduct(agentDir, summary.taskId, "other", caller.getSessionId(), [])).toBeNull();
							await expect(
								runProductTask({
									...options,
									origin: { projectId: origin.projectId, session: "other", anchor: null },
									resume: summary.taskId,
								}),
							).rejects.toThrow("TASK_RESUME_DENIED");
							const eventSequence = db.getLastEventSeq(summary.taskId);
							await harness.session.prompt("/enhanced-task-inspect " + summary.taskId);
							const view = JSON.parse(notices.at(-1)!);
							expect(view.progress).toMatchObject({
								completed: task.steps.length,
								total: task.steps.length,
								finalVerification: "passed",
								currentStepId: null,
							});
							expect(view.budget).toMatchObject({
								requests: sequence,
								tokens: summary.tokens,
								deadline: ledger.deadlineAt,
								requestLimit: 8,
							});
							if (replan) {
								expect(view.replans).toMatchObject([
									{ reason: "parse loses the sign", resumed: true, blockedStepId: task.steps[0]!.stepId },
								]);
								expect(view.steps[1]).toMatchObject({
									recovery: true,
									status: "completed",
									verificationStatus: "passed",
									receipt: { passed: 1 },
								});
								expect(notices.some((s) => s.includes("重规划") && s.includes("blocked"))).toBe(true);
							}

							expect(sequence).toBe(beforeQuery);
							expect(db.getLastEventSeq(summary.taskId)).toBe(eventSequence);
							expect(readFileSync(join(root, file), "utf8")).toBe(initial);
							if (process.env.PI_TASK_TEST_EVIDENCE === "1")
								console.info(
									JSON.stringify({
										mode,
										...summary,
										history: events.filter((e) => e.type === "v2_replan"),
										deadline: ledger.deadlineAt,
									}),
								);
						} finally {
							db.close();
						}
						return;
					}
					expect(wire[0]).not.toContain("Simple requests need no plan");
					expect(wire[0]).toContain("Approved readable files:");
					expect(wire[0]).toContain("testSource=auto");
					if (feature) expect(wire[0]).toContain("# Implement here");
					else expect(wire[0]).not.toContain("# Implement here");
					expect(initialTools).not.toContain("Skip simple tasks");
					expect(initialTools).toContain("before run_tests or edit");
					expect(wire.at(-1)).toContain("at most three short sentences");
					expect(summary.status, JSON.stringify([notices, wire.map((w) => w.slice(-175))])).toBe("completed");
					expect(summary.tests[0].failed).toBe(feature ? 0 : 2);
					expect(summary.tests[0].passed).toBe(feature ? 2 : 0);
					expect(testing).toBe(1);
					const storage = new TaskProvider(
						createTaskStorageScope(createProjectScope({ cwd: summary.workspace, agentDir }), agentDir),
					);
					try {
						const state = storage.get(summary.taskId)!;
						expect(state.task.status).toBe("completed");
						expect(state.steps[0]).toMatchObject({
							status: "completed",
							verificationStatus: "passed",
							validation: { kind: "pytest", suiteId: summary.tests[0].id },
						});
						expect(state.evidence.find((e) => e.pytest)?.pytest).toMatchObject({
							status: "passed",
							passed: 2,
							runId: summary.taskId,
						});
						expect(storage.modelPlanEvents(summary.taskId).filter((e) => e.type === "v2_create")).toHaveLength(1);
					} finally {
						storage.close();
					}
					expect(summary.checks[0].passed).toBe(2);
					const path = join(summary.workspace, summary.tests[0].targets[0]);
					const actual = readFileSync(path, "utf8");
					expect(actual).toBe(feature ? source.replace("from calc", "from new") : source);
					expect(readFileSync(join(summary.workspace, file), "utf8")).toContain("return n + 1");
					if (feature) expect(() => readFileSync(join(root, file))).toThrow("ENOENT");
					else expect(readFileSync(join(root, "calc.py"), "utf8")).toBe(initial);
					if (mode === "cli") {
						writeFileSync(join(summary.workspace, file), initial);
						await harness.session.prompt("/enhanced-task-inspect " + summary.taskId);
						expect(JSON.parse(notices.at(-1)!)).toMatchObject({
							progress: { finalVerification: "unverified" },
							steps: [
								{
									status: "completed",
									verificationStatus: "unverified",
									receipt: { historical: true, status: "passed" },
								},
							],
						});
					}
					if (process.env.PI_TASK_TEST_EVIDENCE === "1")
						console.info(
							JSON.stringify({ ...summary, path, sha256: createHash("sha256").update(actual).digest("hex") }),
						);
				} finally {
					vi.unstubAllEnvs();
					await runner.emit({ type: "session_shutdown", reason: "quit" });
					harness.cleanup();
				}
				return;
			}
			if (mode === "crash" || mode === "replan-crash" || mode === "replan-switch") {
				const child = fork(
					new URL("../fixtures/task-product-child.ts", import.meta.url),
					[
						JSON.stringify({ ...options, signal: undefined }),
						mode === "replan-switch" ? "switch" : replan ? "2" : "1",
					],
					{ execArgv: ["--experimental-strip-types"], stdio: ["ignore", "ignore", "inherit", "ipc"] },
				);
				const [exitCode] = await once(child, "exit");
				expect(exitCode).toBe(79);
				const [taskId] = readdirSync(join(agentDir, "pi-enhanced", "product"));
				const manifest = JSON.parse(
					readFileSync(join(agentDir, "pi-enhanced", "product", taskId!, "session.json"), "utf8"),
				);
				workspaces.add(manifest.workspace);
				const before = new TaskProvider(
					createTaskStorageScope(createProjectScope({ cwd: manifest.workspace, agentDir }), agentDir),
				);
				const step = before.get(taskId!)!.steps[0]!;
				before.close();
				expect(step.validation?.kind).toBe("pytest");
				expect(sequence).toBe(mode === "replan-switch" ? 4 : replan ? 5 : 3);
				const previous = storedBudgetSnapshot({ databasePath: before.scope.databasePath, id: taskId! })!;
				const resumed = await runProductTask({ ...options, resume: taskId });
				if (mode === "replan-switch") {
					expect(resumed.task?.task.status, JSON.stringify([resumed.blocked, progress])).toBe("paused");
					expect(resumed.task?.steps.map((s) => s.status)).toEqual(["blocked", "running"]);
					expect(resumed.task?.steps[0]?.validation).toEqual(step.validation);
					expect(resumed.task?.steps[1]?.validation?.kind).toBe("pytest");
					expect(resumed.task?.lastCheckpoint?.planRevision).toBe(3);
					expect(testing).toBe(2);
					expect(sequence).toBe(6);
					return;
				}
				if (replan) {
					expect(
						resumed.task?.task.status,
						JSON.stringify([resumed.blocked, wire.map((s) => s.slice(-160))]),
					).toBe("completed");
					expect(resumed.task?.steps[0]!.validation).toEqual(step.validation);
					expect(resumed.task?.steps[1]!.verificationStatus).toBe("passed");
					expect(testing).toBe(2);
					expect(resumed.budget.requestsStarted).toBe(sequence);
					expect(storedBudgetSnapshot({ databasePath: before.scope.databasePath, id: taskId! })!.deadlineAt).toBe(
						previous.deadlineAt,
					);
					expect(
						resumed.task?.evidence.filter(
							(e) => e.kind === "sandbox_pytest" && e.confidenceClass === "validated",
						),
					).toHaveLength(3);
					return;
				}
				expect(resumed.task?.task.status, JSON.stringify([resumed.blocked, wire.map((m) => m.slice(-80))])).toBe(
					"completed",
				);
				expect(resumed.task?.steps[0]?.validation).toEqual(step.validation);
				expect(resumed.budget.requestsStarted).toBe(sequence);
				expect(testing).toBe(1);
				expect(
					resumed.task?.evidence.filter((e) => e.kind === "sandbox_pytest" && e.confidenceClass === "validated"),
				).toHaveLength(1);
				return;
			}
			if (mode === "no-docker") vi.stubEnv("PATH", root);
			let failedWrite = "";
			if (mode === "missing-write" || mode === "unknown-write") {
				const start = TaskProvider.prototype.startAttempt,
					end = TaskProvider.prototype.endAttempt;
				vi.spyOn(TaskProvider.prototype, "startAttempt").mockImplementation(function (this: TaskProvider, attempt) {
					if (attempt.toolName === "edit" && !failedWrite) {
						failedWrite = attempt.toolCallId;
						if (mode === "missing-write") throw Error("write tracking unavailable");
					}
					return start.call(this, attempt);
				});
				vi.spyOn(TaskProvider.prototype, "endAttempt").mockImplementation(function (this: TaskProvider, ...args) {
					if (mode === "unknown-write" && args[1] === failedWrite) throw Error("write status unavailable");
					return end.apply(this, args);
				});
			}
			let result = await runProductTask(options);
			workspaces.add(result.workspace);
			if (mode === "source-overflow") {
				expect(result.blocked).toBe("MA4_GENERATED_CASE_LIMIT");
				expect(sequence).toBe(4);
				expect(testing).toBe(2);
				expect(result.suites).toHaveLength(0);
				expect(result.changes).toHaveLength(0);
				return;
			}
			if (mode === "preparation-budget" || mode === "preparation-tokens") {
				const code = mode === "preparation-budget" ? "GATEWAY_FUTURE_REQUEST_BUDGET" : "GATEWAY_FUTURE_TOKEN_BUDGET";
				expect(result.budget.denials).toMatchObject([{ code, upstreamForwarded: false }]);
				expect(sequence).toBe(2);
				expect(result.blocked).toBe(code);
				expect(result.task?.task.status).toBe(mode === "preparation-budget" ? "budget_exhausted" : "paused");
				expect(progress.join(" ")).toContain("测试准备中断 " + code);
				expect(progress.join(" ")).toContain("审查");
				expect(result.suites).toHaveLength(0);
				expect(result.changes).toHaveLength(0);
				return;
			}
			if (mode.startsWith("truncated-")) {
				expect(result.budget.requestOutcomes.find((o) => o.modelStopReason === "length")?.actualMaxTokens).toBe(2048);
				expect(result.budget.requestsStarted).toBe(sequence);
				expect(result.budget.limits.maxTotalTokens).toBe(50_000);
				expect(progress.join(" ")).toContain("截断");
				if (mode === "truncated-twice" || mode === "truncated-cancel") {
					expect(testing).toBe(mode === "truncated-twice" ? 2 : 1);
					expect(sequence).toBe(2 + testing);
					expect(result.suites).toHaveLength(0);
					expect(result.changes).toHaveLength(0);
					expect(result.task?.task.status).not.toBe("completed");
					expect(result.blocked).toBe(mode === "truncated-twice" ? "TASK_TEST_OUTPUT_TRUNCATED" : "TASK_CANCELLED_OR_TIMEOUT");
					if (mode === "truncated-twice") expect(progress.join(" ")).toContain("审查");
					return;
				}
				expect(wire[mode === "truncated-edit" ? 4 : 3]).toContain(mode === "truncated-edit" ? "one complete tool call" : "complete pytest");
				expect(result.suites[0]?.version).toBe(1);
				expect(result.task?.task.status).toBe("completed");
				expect(result.changes[0]?.after).toBe("def add_one(n):\n    return n + 1\n");
				expect(result.suites[0]?.files.at(-1)?.content).toBe(source);
				expect(result.task?.steps[0]?.verificationStatus).toBe("passed");
				return;
			}
			if (mode === "missing-write" || mode === "unknown-write") {
				expect(failedWrite).not.toBe("");
				if (mode === "unknown-write") expect(result.task?.task.status).toBe("needs_reconciliation");
				expect(result.task?.task.status).not.toBe("completed");
				expect(readFileSync(join(result.workspace, file), "utf8")).toBe(
					mode === "missing-write" ? initial : initial.replace("return n", "return n + 2"),
				);
				return;
			}
			if (mode === "partial") {
				expect(testing).toBe(1);
				expect(result.suites[0]?.files).toHaveLength(2);
				expect(result.suites[0]?.failToPass).toContain("test_calc.py::test_add");
				expect(result.task?.evidence.find((e) => e.pytest)?.pytest).toMatchObject({ status: "passed", passed: 3 });
			}
			if (replan) {
				expect(
					result.task?.steps[0]?.status,
					JSON.stringify([result.blocked, wire.map((s) => s.slice(-150))]),
				).toBe("blocked");
				expect(result.task?.task.status).not.toBe("completed");
				expect(result.budget.requestsStarted).toBe(sequence);
				if (mode === "replan-cancel" || mode === "replan-timeout") {
					expect(result.task?.task.status).toBe(mode === "replan-cancel" ? "paused" : "budget_exhausted");
					expect(result.blocked).toContain(mode === "replan-cancel" ? "CANCELLED" : "TIMEOUT");
					expect(sequence).toBe(5);
					expect(result.changes).toHaveLength(0);
				} else if (mode === "replan-budget") {
					expect(result.task?.task.status).toBe("budget_exhausted");
					expect(sequence).toBeLessThanOrEqual(5);
				} else expect(result.task?.steps[1]?.verificationStatus).toBe("failed");
				return;
			}
			if (mode === "delivery-drift") {
				expect(result.task?.task.status).not.toBe("completed");
				expect(result.blocked).toBe("TASK_DELIVERY_CHANGED");
				expect(result.task?.steps[0]?.verificationStatus).toBe("unverified");
				return;
			}
			if (mode === "custom-policy") {
				expect(result.changes).toHaveLength(0);
				expect(readFileSync(join(result.workspace, file), "utf8")).toBe(initial);
				expect(wire.at(-1)).toContain("denied");
				return;
			}
			if (mode === "cancel") {
				expect(sequence).toBe(3);
				expect(result.task?.task.status).toBe("paused");
				expect(result.suites).toHaveLength(1);
				expect(result.changes).toHaveLength(0);
				expect(result.blocked).toContain("CANCELLED");
				return;
			}
			if (mode === "no-image" || mode === "no-docker") {
				if (mode === "no-docker") expect(result.blocked).toBe("TASK_CONTAINER_CLEANUP_UNCONFIRMED");
				expect(result.task?.task.status).not.toBe("completed");
				expect(result.task?.steps).toHaveLength(1);
				expect(result.task?.evidence.some((e) => e.confidenceClass === "validated")).toBe(false);
				expect(result.changes).toHaveLength(0);
				expect(result.suites).toHaveLength(0);
				if (mode === "no-docker") {
					expect(progress).toContain("TASK_CONTAINER_CLEANUP_UNCONFIRMED");
					expect(result.task?.steps[0]?.verificationStatus).toBe("unverified");
					expect(readFileSync(join(root, "calc.py"), "utf8")).toBe(initial);
					expect(result.task?.lastCheckpoint).toBeTruthy();
				} else expect(progress.join(" ")).toMatch(/MA4_|MA5_|TASK_TEST_UNAVAILABLE/);
				return;
			}
			if (mode === "budget") {
				expect(sequence).toBeLessThanOrEqual(2);
				expect(result.budget.requestsStarted).toBe(sequence);
				expect(result.task?.task.status).toBe("budget_exhausted");
				expect(result.changes).toHaveLength(0);
				expect(result.suites).toHaveLength(0);
				expect(result.blocked).toBeTruthy();
				return;
			}
			if (mode === "tamper") {
				const calls = sequence;
				writeFileSync(join(result.workspace, result.suites[0]!.files[0]!.path), "def test_fake(): assert True\n");
				await expect(runProductTask({ ...options, resume: result.taskId })).rejects.toThrow();
				expect(sequence).toBe(calls);
				return;
			}
			if (mode === "resume") {
				expect(result.task?.task.status).toBe("running");
				const suiteId = result.suites[0]?.suiteId;
				result = await runProductTask({ ...options, resume: result.taskId });
				expect(result.suites[0]?.suiteId).toBe(suiteId);
				expect(testing).toBe(1);
			}
			if (mode === "stale-plan") {
				expect(
					result.task?.task.planRevision,
					JSON.stringify([progress, result.blocked, wire.map((s) => s.slice(-130))]),
				).toBe(3);
				expect(result.task?.steps[0]).toMatchObject({
					status: "completed",
					verificationStatus: "unverified",
					validation: { kind: "pytest", planRevision: 3 },
				});
				expect(result.task?.steps[1]?.status).toBe("blocked");
				expect(result.task?.evidence.find((e) => e.pytest)?.pytest).toMatchObject({ status: "passed", passed: 2 });
				expect(result.changes).toHaveLength(0);
				expect(result.task?.task.status).not.toBe("completed");
				return;
			}
			if (mode === "regression") {
				expect(result.suites).toHaveLength(2);
				expect(result.budget.requestsStarted).toBe(8);
				expect(result.task?.task.status).toBe("budget_exhausted");
				expect(result.blocked).toBe("GATEWAY_REQUEST_LIMIT");
				expect(result.task?.steps[1]?.status).toBe("running");
				expect(result.task?.steps[0]?.verificationStatus).toBe("failed");
				expect(result.task?.evidence.find((e) => e.sourceRef === "host:regression")?.pytest?.status).toBe("failed");
				expect(wire.at(-2)).toContain("regression");
				return;
			}
			expect(result.task?.task.status, JSON.stringify([result.blocked, wire.map((v) => v.slice(-120))])).toBe(
				"completed",
			);
			expect(result.task?.steps[0]?.verificationStatus).toBe("passed");
			if (reuse) expect(testing).toBe(0);

			if (mode === "case-limit") {
				expect(wire[4]).toMatch(/34 expanded cases.*limit is 32/);
				const revision = JSON.parse(wire[4]).find((m: { role: string }) => m.role === "user").content;
				const prompt = typeof revision === "string" ? revision : revision[0].text;
				const request = JSON.parse(prompt.split("\n").find((s: string) => s.startsWith('{"mode":')));
				expect(request.revisionReason).toMatchObject({
					code: "MA4_GENERATED_CASE_LIMIT", stage: "static", expandedCases: 34, limit: 32, remainingRevisions: 1,
				});
				expect(progress.some((message) => /参数化展开后.*34.*上限.*32/.test(message))).toBe(true);
				expect(result.suites).toHaveLength(1);
				expect(result.suites[0]).toMatchObject({ version: 2, baseline: { failed: 32, passed: 0 } });
				expect(result.task?.evidence.find((e) => e.pytest)?.pytest).toMatchObject({ passed: 32, failed: 0 });
				expect(result.budget.requestsStarted).toBe(9);
				expect(result.budget.limits.maxRequests).toBe(14);
				return;
			}
			if (mode === "source-policy") {
				expect(wire[3]).toContain("Unsupported Python: ValueError at line 1");
				expect(wire[3]).toContain("Remove unsupported imports");
				expect(wire[3]).toMatch(/35 expanded cases.*limit is 32/);
				expect(result.suites[0]?.version).toBe(2);
			}
			if (mode === "revision") {
				expect(testing).toBe(2);
				expect(result.suites[0]?.version).toBe(2);
			}
			if (mode === "supplement") {
				expect(result.suites[0]?.files).toHaveLength(2);
				expect(result.suites[0]?.passToPass).toContain("test_calc.py::test_existing");
			}
			const expected = reuse ? existing : feature ? source.replace("from calc", "from new") : source;
			expect(result.suites[0]?.baseline).toMatchObject({
				failed: feature ? 0 : mode === "partial" ? 3 : 2,
				passed: feature ? 2 : mode === "supplement" ? 1 : 0,
			});
			expect(result.suites[0]?.files.at(-1)?.content).toBe(expected);
			expect(readFileSync(join(result.workspace, result.suites[0]!.files.at(-1)!.path), "utf8")).toBe(expected);
			expect(result.task?.evidence.find((e) => e.pytest)?.pytest).toMatchObject({
				passed: mode === "supplement" || mode === "partial" ? 3 : 2,
				status: "passed",
			});
			expect(result.budget.requestsStarted).toBe(sequence);
			if (feature) {
				expect(wire[2]).toContain("TASK_EDIT_BEFORE_TESTS_REQUIRED");
				expect(testing).toBe(1);
			}
			if (!reuse) expect(wire[feature ? 4 : 2]).toContain("preparing a pytest suite");
			if (!feature && !reuse) expect(wire[mode === "revision" || mode === "source-policy" ? 4 : 3]).toContain("failed");
			if (feature) expect(() => readFileSync(join(root, file))).toThrow("ENOENT");
			else expect(readFileSync(join(root, "calc.py"), "utf8")).toBe(initial);
			expect(result.changes[0]?.after).toContain("return n + 1");
		} finally {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			await close(stub.server);
			if (process.env.PI_TASK_KEEP_DEMO === "1" && cli && (retry || replan)) console.info("Demo " + parent);
			else {
				for (const w of workspaces)
					if (w.startsWith(join(tmpdir(), "pi-product-"))) rmSync(w, { recursive: true, force: true });
				rmSync(parent, { recursive: true, force: true });
			}
		}
	},
	120000,
);
