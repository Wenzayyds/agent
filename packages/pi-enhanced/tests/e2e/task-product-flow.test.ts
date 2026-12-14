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
import { taskView } from "../../src/task-manager/view.ts";
import { TaskService } from "../../src/task-manager/service.ts";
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
		"cli-flash-high",
		"cli-semantic",
		"cli-reading",
		"cli-refactor",
		"cli-refactor-split",
		"cli-refactor-missing",
		"cli-refactor-regression",
		"cli-replan",
		"cli-retry",
		"cli-bug-split-existing",
		"cli-bug-split-generated",
		"cli-bug-split-budget",
		"cli-independent-bugs",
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
		"truncated-high",
		"truncated-twice",
		"truncated-cancel",
		"preparation-budget",
		"preparation-tokens",
		"revision",
		"source-policy",
		"read-repeat",
		"read-pages",
		"source-overflow",
		"case-limit",
		"supplement",
		"supplement-revise",
		"supplement-denied",
		"invalid-twice",
		"preparation-crash",
		"partial",
		"missing-write",
		"unknown-write",
		"budget",
		"cancel",
		"no-image",
		"no-docker",
		"tamper",
		"resume",
		"early-stop",
		"dispute-revise",
		"dispute-clarify",
		"dispute-invalid",
		"dispute-denied",
		"progress-stop",
		"repeat-read",
		"dispute",
		"no-progress",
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
		const semantic = mode === "cli-semantic";
		const dispute = mode.startsWith("dispute");
		const high = mode === "cli-flash-high" || mode === "truncated-high";
		const highRequests: Record<string, unknown>[] = [];
		const refactor = mode.startsWith("cli-refactor");
		const split = refactor && mode !== "cli-refactor";
		const feature = mode === "feature" || mode === "cli-feature";
		const replan = mode.includes("replan");
		const longReview = mode === "cli-review-budget" || mode === "cli-review-overflow";
		const shared = mode === "cli-shared-budget";
		const splitBug = mode.startsWith("cli-bug-split-");
		const independent = mode === "cli-independent-bugs";
		const retry = mode === "cli-retry" || mode === "unknown-write" || longReview || shared || splitBug;
		mkdirSync(agentDir);
		writeFileSync(
			join(agentDir, "pi-enhanced.json"),
			JSON.stringify({
				modules: { "task-manager": { mode: "v2", modelPlanTool: true, ...((shared || high) && { multiAgentTokenBudget: true }), ...(high && {modelProfile:"flash-high"}) } },
				budget: high ? {tier:"premium"} : {
					tier: cli && !semantic && !replan && !retry && !independent ? "standard" : "premium",
					...(mode.startsWith("truncated-") && { maxOutputTokensPerRequest: 2048 }),
					maxRequests: mode === "budget" || mode === "cli-bug-split-budget" ? 2 : mode === "replan-budget" ? 5 : mode === "case-limit" || mode.startsWith("read-") ? 14 : 8,
					...((dispute || mode === "progress-stop") && mode !== "dispute-denied" && { maxRequests: 10 }),
					...(mode === "preparation-budget" && { maxRequests: 4 }),
					...(mode === "preparation-tokens" && { tier: "economy" }),
				},
			}),
		);
		const original = replan
			? "def parse(n):\n    return abs(n)\n\ndef add_one(n):\n    return parse(n) + 1\n"
			: "def add_one(n):\n    return n\n" + (independent ? "\ndef parse(n):\n    return abs(n)\n" : "");
		const twoSteps = mode === "regression" || mode === "stale-plan";
		const initial = twoSteps || refactor ? original.replace("return n", "return n + 1") : original;
		if (feature) writeFileSync(join(root, "README.md"), "# Calculator\n");
		else writeFileSync(join(root, "calc.py"), initial);
		const source =
			"import pytest\nfrom calc import add_one\n@pytest.mark.parametrize('n,y', [(1,2),(-1,0)])\ndef test_increment(n,y):\n    assert add_one(n)==y\n";
		const reuse = mode === "reuse" || mode === "discovery" || mode === "cli-bug-split-existing";
		if (mode === "custom-policy") writeFileSync(join(root, "pytest.ini"), "[pytest]\npython_files = calc*.py\n");
		const supplement = mode.startsWith("supplement");
		const existing =
			supplement
				? "from calc import add_one\ndef test_existing(): assert add_one(1)>0\n"
				: mode === "partial"
					? "from calc import add_one\ndef test_add(): assert add_one(1)==2\n"
					: "from calc import add_one\ndef test_add(): assert add_one(1)==2\ndef test_negative(): assert add_one(-1)==0\n";
		if (reuse || supplement || mode === "partial") writeFileSync(join(root, "test_calc.py"), existing);
		const workspaces = new Set<string>();
		const file = feature ? "new.py" : "calc.py";
		let workspace = "";
		let sequence = 0,
			testing = 0;
		const wire: string[] = [];
		const reviews: Record<string, unknown>[] = [];
		let initialTools = "";
		const toolBytes: number[] = [];
		const stub = await startStubProvider((body, response) => {
			const index = ++sequence;
			if (high) highRequests.push(body);
			if (cli && index === 1) initialTools = JSON.stringify(body.tools);
			if (cli) toolBytes.push(body.tools ? Buffer.byteLength(JSON.stringify(body.tools)) : 0);
			wire.push(JSON.stringify(body.messages));
			const call = (name: string, args: Record<string, unknown>) => toolCallSse(name, args, index + 40, 12);
			if ((semantic || dispute) && wire.at(-1)!.includes("Review candidate pytest")) {
				reviews.push(body);
				const decision = mode === "dispute-revise" ? "revise" : mode === "dispute-clarify" ? "clarify" : "accept";
				const answer = mode === "dispute-invalid" ? "incomplete" : JSON.stringify({
					decision, reason: decision === "accept" ? "none" : decision === "clarify" ? "ambiguity" : "boundary",
					line: decision === "revise" ? 3 : 0,
				});
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(textSse(answer, 42, 15));
				return;
			}
			const generation = JSON.stringify((body.messages as unknown[])[0]).includes("preparing a pytest suite");
			if (generation) testing++;
			if (generation && semantic) {
				const reply = testing === 1
					? call("read", { path: "calc.py" })
					: textSse("```python\n" + source + "```", 60, 36);
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(reply);
				return;
			}
			const n = index - testing - reviews.length - (mode === "truncated-edit" && index > 4 ? 1 : 0);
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
			if (generation && mode === "truncated-high" && testing === 1) {
				const cut = textSse("", 51, 8192)
					.replace('"content":""', '"reasoning_content":"private-cut"')
					.replace('"finish_reason":"stop"', '"finish_reason":"length"')
					.replace('"usage":{', '"usage":{"completion_tokens_details":{"reasoning_tokens":8192},');
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(cut);
				return;
			}
			if (generation && (mode === "truncated-twice" || mode === "truncated-cancel" || (mode === "truncated-test" && testing === 1))) {
				const draft = textSse("```python\ndef test_cut(", 51, 2048).replace('"finish_reason":"stop"', '"finish_reason":"length"');
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(draft);
				return;
			}
			if (generation && mode.startsWith("read-")) {
				const paged = mode === "read-pages";
				const submit = testing >= 5 || wire.at(-1)!.includes("Repeated complete reads");
				const reply = submit ? textSse("```python\n" + source + "```", 60, 36) :
					call("read", { path: "calc.py", ...(paged ? {offset: 1 + (testing % 2), limit: 1} : {}) });
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(reply);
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
			if (refactor && n > 1) {
				const write = (path: string, oldText: string, newText: string) => call("edit", { path, edits: [{oldText, newText}] });
				const extra = split ? "from ops import increment\nfrom signed import normalize\ndef test_api():\n    assert increment(3)==4\n    assert normalize(-2)==-2\n" : "";
				const actions = split ? [
					write("ops.py", "# Implement here", "def increment(n): return n + 1"),
					write("signed.py", "# Implement here", mode === "cli-refactor-missing" ? "# TODO" : "def normalize(n): return n"),
					write("calc.py", initial.trim(), mode === "cli-refactor-missing" ? initial.trim() + " # unchanged" :
						"from ops import increment\nfrom signed import normalize\ndef add_one(n): return increment(normalize(n))" +
						(mode === "cli-refactor-regression" ? " + 1" : "")),
					call("run_tests", {}),
				] : [
					call("run_tests", {}),
					write("calc.py", initial.trim(), "def increment(n): return n + 1\ndef add_one(n): return increment(n)"),
					call("run_tests", {}),
				];
				const reply = generation ? textSse("```python\n" + source + extra + "```", 80, 75) :
					actions[n - 2] ?? textSse("Observed tests only", 60, 4);
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(reply);
				return;
			}
			if (replan || retry || independent) {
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
				if (splitBug || independent) {
					const work = { id: "fix", title: "Fix increment", expectedOutcome: "Return n plus one", verification: "pytest", timing: "before" };
					const plan = (steps: object[]) => ({
						name: "enhanced_task_plan_update", args: { change: { action: "create", goal: "Fix signed increments", steps } },
					});
					if (independent) {
						if (n === 1) return void send(batch(plan([work, {
							...work, id: "sign", title: "Repair parse", expectedOutcome: "Preserve sign", dependsOn: ["fix"],
						}]), tests));
						if (n === 2) return void send(batch(edit("return n", "return n + 1"), tests));
						if (n === 3) return void send(batch(tests));
						if (n === 4) return void send(batch(edit("return abs(n)", "return n"), tests));
						return void send(textSse("Review results", 54, 5));
					}
					const read = { id: "read", title: "Read calc.py", expectedOutcome: "Locate add_one", verification: "none" };
					if (n === 1 || mode === "cli-bug-split-budget") return void send(batch(plan([
						...(reuse ? [] : [read]),
						{ ...work, id: "repro", title: "Reproduce", expectedOutcome: "Failing baseline" },
						{ ...work, timing: "after", dependsOn: reuse ? ["repro"] : ["read", "repro"] },
					])));
					if (n === 2 && latest.includes("TASK_V2_BUG_PHASE_SPLIT") && latest.includes("timing=before")) {
						if (reuse) return void send(batch(plan([work]), tests));
						return void send(batch({ name: "read", args: { path: file } }, plan([read, { ...work, dependsOn: ["read"] }])));
					}
					if (!reuse && n === 3 && latest.includes('"steps"')) {
						const { task, steps } = JSON.parse(latest);
						return void send(batch({ name: "enhanced_task_plan_update", args: { change: {
							action: "advance", taskId: task.taskId, revision: task.revision, stepId: steps[0].stepId, status: "completed",
						} } }, tests));
					}
					if (latest.includes('"status":"failed"')) {
						if (n === (reuse ? 3 : 4)) return void send(batch(edit("return n", "return n + 2"), tests));
						return void send(batch(edit("return n + 2", "return n + 1"), tests));
					}
					return void send(textSse("Review results", 54, 5));
				}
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
			if (cli && !refactor) {
				const messages = (body.messages as { role: string; content: string | { text: string }[] }[]).map((m) => ({
					role: m.role,
					content: typeof m.content === "string" ? m.content : (m.content ?? []).map((x) => x.text).join(""),
				}));
				const request =
					messages.find((m) => m.role === "user" && m.content.includes("Approved editable files:"))?.content ?? "";
				const latest = messages.at(-1)!.content;
				const send = (s: string) => {
					if (high) {
						const tag = (generation ? "test" : "code") + "-marker-" + index;
						s = s.replace('"delta":{"role":"assistant"', '"delta":{"role":"assistant","reasoning_content":"' + tag + '"')
							.replace('"usage":{', '"usage":{"completion_tokens_details":{"reasoning_tokens":2},');
					}
					response.writeHead(200, { "Content-Type": "text/event-stream" }).end(s);
				};
				const target = /Approved editable files: \["(\w+\.py)"\]/.exec(request)?.[1];
				if (generation) {
					if (high && testing === 1) return void send(call("read", {path:"calc.py"}));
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
									...(mode === "cli-reading" ? [{
										id: "read", title: "Read " + target + " to understand the interface",
										expectedOutcome: "Locate add_one", verification: "none",
									}] : []),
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
			if (generation && (mode === "preparation-crash" || mode === "invalid-twice" || mode === "supplement-denied" || (mode === "supplement-revise" && testing === 1))) {
				const bad = "from calc import add_one\ndef test_bad(): assert add_one(1) != 0\n";
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(textSse("```python\n" + bad + "```", 51, 25));
				return;
			}
			if (dispute && !generation && n >= 3) {
				const request = n===3 ? edit("return n","return n + 2") :
					n===5 ? edit("return n + 2","return 2 + n") : call("run_tests",{});
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(request);
				return;
			}
			if (mode === "progress-stop" && !generation && n >= 3) {
				const reply = n === 4 ? edit("return n","return n + 1") : n === 6 ? call("run_tests",{}) : textSse("Done", 55, 5);
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(reply);
				return;
			}
			if (mode === "repeat-read" && n >= 2) {
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(call("read", { path: file, limit: 100 + n }));
				return;
			}
			if (mode === "early-stop" && n === 3) {
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(textSse("All done", 66, 5));
				return;
			}
			if (mode === "no-progress" && n >= 2) {
				const reply = n % 2 === 0 ? call("enhanced_task_get", {}) :
					call("enhanced_task_plan_update", {change: {action:"create", goal:"Again", steps:[{id:"fix", title:"Fix calc", expectedOutcome:"Add one", verification:"pytest"}]}});
				response.writeHead(200, { "Content-Type": "text/event-stream" }).end(reply);
				return;
			}
			const answer = generation
				? textSse(
						"```python\n" +
							(mode === "revision" && testing === 1
								? "def test_invalid(: pass\n"
								: testing === 1 || mode === "revision" || mode === "source-policy" || mode === "truncated-test" || mode === "truncated-high"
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
								goal: refactor ? "Keep add_one behavior and extract operations" : "Add one",
								steps: [
									{
										id: "fix",
										title: "Fix calc",
										expectedOutcome: mode === "revision" ? "Invented constraint: reject zero" : "Increment by one",
										verification: "pytest",
										...(feature || split || mode === "custom-policy" ? { timing: "after" } : {}),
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
										: n === (mode === "resume" ? 5 : mode === "early-stop" ? 4 : 3)
											? edit("return n", "return n + 1")
											: n === (mode === "resume" ? 6 : mode === "early-stop" ? 5 : 4)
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
				goal: semantic ? "Calculate the next interval endpoint with add_one(n), exactly n plus one." : refactor
					? "Keep add_one behavior. " + (split ? "Delegate to ops.increment and signed.normalize, a sign-preserving identity." : "Extract an internal helper.")
					: replan || independent
					? "Fix add_one for positive and negative integers. parse must preserve the input sign."
					: "Make add_one add one for positive and negative integers.",
				editFiles: split ? ["calc.py", "ops.py", "signed.py"] : [file],
				files:
					mode === "custom-policy"
						? ["calc.py", "pytest.ini"]
						: feature
							? []
							: reuse || supplement || mode === "partial"
								? ["calc.py", "test_calc.py"]
								: ["calc.py"],
				newFiles: split ? ["ops.py", "signed.py"] : feature ? [file] : [],
				targets: mode === "reuse" ? ["test_calc.py"] : [],
				intent: feature || refactor || mode === "custom-policy" || twoSteps ? ("feature" as const) : ("bug" as const),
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
							if (high) {
								expect(message).toContain("flash-high");
								expect(message).toContain("240000");
							}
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
					if (refactor) {
						if (mode === "cli-refactor-missing" || mode === "cli-refactor-regression") {
							expect(summary.status).not.toBe("completed");
							if (mode === "cli-refactor-regression") expect(summary.tests[0].failed).toBe(2);
							else {
								expect(summary.tests).toHaveLength(0);
								expect(summary.blocked).toBe("MA4_BASELINE_INCOMPLETE");
							}
						} else {
							expect(summary.status, JSON.stringify(summary)).toBe("completed");
							expect(summary.changes).toEqual(split ? ["calc.py", "ops.py", "signed.py"] : ["calc.py"]);
							expect(summary.tests[0].baseline).toBe("passed");
							expect(summary.checks[0]).toMatchObject({status:"passed",passed:split ? 3 : 2});
							expect(wire.at(-1)).toContain("structural delegation");
						}
						expect(wire[0]).toContain("new public APIs");
						expect(summary.structureVerification).toBe("not_run");
						expect(readFileSync(join(root, file), "utf8")).toBe(initial);
						return;
					}
					if (replan || retry || independent) {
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
							if (mode === "cli-bug-split-budget") {
								expect(wire[1]).toContain("TASK_V2_BUG_PHASE_SPLIT");
								expect(summary).toMatchObject({ status: "budget_exhausted", tests: [], changes: [] });
								expect(sequence).toBe(2);
								expect(ledger.status.requestsStarted).toBe(2);
								expect(events.some((e) => e.type === "v2_create" || e.type === "v2_preparation")).toBe(false);
								expect(receipts).toHaveLength(0);
								return;
							}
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
							if (mode === "cli-bug-split-generated") {
								expect(task.steps[0]).toMatchObject({ status: "completed", verificationStatus: "not_required" });
								expect(task.steps[1]?.dependsOn).toEqual([task.steps[0]!.stepId]);
							}
							const checks = mode === "cli-bug-split-generated" ? task.steps.slice(1) : task.steps;
							expect(checks.every((s) => s.status === "completed" && s.verificationStatus === "passed")).toBe(true);
							expect(summary.tests[0].baseline).toBe("failed");
							expect(db.verifyConsistency(summary.taskId)).toBe(true);
							if (splitBug) {
								expect(wire[1]).toContain("TASK_V2_BUG_PHASE_SPLIT");
								expect(testing).toBe(reuse ? 0 : 1);
								expect(events.filter((e) => e.type === "v2_create")).toHaveLength(1);
								expect(events.filter((e) => e.data.event === "baseline_started")).toHaveLength(1);
								expect(checks).toHaveLength(1);
								expect(summary.tests).toHaveLength(1);
							}
							if (independent) {
								expect(task.steps[1]?.dependsOn).toEqual([task.steps[0]!.stepId]);
								expect(summary.tests).toMatchObject([{baseline: "failed"}, {baseline: "failed"}]);
								expect(receipts.map((e) => [e.stepId, e.pytest!.passed])).toEqual([
									[task.steps[0]!.stepId, 2], [task.steps[0]!.stepId, 2], [task.steps[1]!.stepId, 1],
								]);
								expect(receipts[1]!.sourceRef).toBe("host:regression");
							} else if (replan) {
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
					expect(testing).toBe(high || semantic ? 2 : 1);
					if (high) {
						const history: Record<string,string[]> = { test:[], code:[] };
						for (const [i,body] of highRequests.entries()) {
							const role = wire[i]!.includes("preparing a pytest suite") ? "test" : "code";
							expect(body).toMatchObject({model:"deepseek-flash", thinking:{type:"enabled"}, reasoning_effort:"high"});
							expect(body.temperature).toBeUndefined();
							expect(body.max_tokens).toBe(i === sequence - 1 ? 4096 : 8192);
							const replies = (body.messages as Record<string,unknown>[]).filter(m => m.role === "assistant");
							expect(replies.map(m => m.reasoning_content)).toEqual(history[role]);
							expect(JSON.stringify(replies.map(m => m.content))).not.toContain("-marker-");
							history[role]!.push(role+"-marker-"+(i+1));
						}
						expect(notices.join(" ")).not.toContain("-marker-");
					}
					const storage = new TaskProvider(
						createTaskStorageScope(createProjectScope({ cwd: summary.workspace, agentDir }), agentDir),
					);
					try {
						const state = storage.get(summary.taskId)!;
						if (high) {
							const ledger = storedBudgetSnapshot({databasePath:storage.scope.databasePath,id:summary.taskId})!.status;
							expect(ledger.limits).toMatchObject({maxTotalTokens:240000,maxRequests:18,maxTotalCostUsd:0.11,requestTimeoutMs:120000});
							expect(ledger.requestOutcomes.every(o=>o.reasoningTokens===2)).toBe(true);
							expect(ledger.actualTotalTokens).toBe(ledger.actualInputTokens + ledger.actualOutputTokens);
							expect(ledger.requestsStarted).toBe(sequence);
						}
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
						if (mode === "cli-reading") {
							expect(state.steps).toHaveLength(1);
							expect(state.steps[0]!.expectedOutcome).toContain("Locate add_one");
							expect(state.evidence.some(e => e.confidenceClass === "model_claim")).toBe(false);
						}
					} finally {
						storage.close();
					}
					if (semantic) {
						const afterRead = wire.filter((w) => w.includes("preparing a pytest suite"))[1]!;
						expect(afterRead).toContain("def add_one(n)");
						expect(afterRead).not.toContain("return n");
						expect(reviews).toHaveLength(0);
						expect(notices.join(" ")).not.toContain("独立复核");
						expect(wire[0]).toContain("Default to one pytest step");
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
			if (mode === "preparation-crash" || mode === "crash" || mode === "replan-crash" || mode === "replan-switch") {
				const child = fork(
					new URL("../fixtures/task-product-child.ts", import.meta.url),
					[
						JSON.stringify({ ...options, signal: undefined }),
						mode === "preparation-crash" ? "preparation" : mode === "replan-switch" ? "switch" : replan ? "2" : "1",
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
				const events = before.modelPlanEvents(taskId!);
				before.close();
				if (mode === "preparation-crash") {
					expect(step.validation?.kind).toBe("prepare_pytest");
					expect(events.findLast(e => e.type === "v2_preparation")?.data.event).toBe("baseline_observed");
					expect(sequence).toBe(3);
					await expect(runProductTask({ ...options, resume: taskId })).rejects.toThrow();
					expect(sequence).toBe(3);
					return;
				}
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
			if (mode === "invalid-twice" || mode === "supplement-denied" || mode === "supplement-revise") {
				expect(testing, JSON.stringify(progress)).toBe(2);
				const storage = new TaskProvider(createTaskStorageScope(createProjectScope({ cwd: result.workspace, agentDir }), agentDir));
				try {
					const events = storage.modelPlanEvents(result.taskId).filter(e => e.type === "v2_preparation");
					expect(events.filter(e => e.data.event === "baseline_started")).toHaveLength(2);
					expect(events.filter(e => e.data.event === "source_check_started")).toHaveLength(supplement ? 1 : 0);
					if (mode !== "supplement-revise") {
						const view = taskView(new TaskService(storage, 12), result.taskId);
						expect(view?.progress.blockedReason).toBe("MA4_GENERATED_SOURCE_REJECTED");
						expect(view?.recovery.candidate).toBe(false);
					}
				} finally {
					storage.close();
				}
				expect(wire[3]).toContain("MA4_GENERATED_SOURCE_REJECTED");
				expect(wire[3]).toContain("COMPARISON");
				if (mode === "supplement-revise") {
					expect(result.task?.task.status, JSON.stringify(progress)).toBe("completed");
					expect(result.suites[0]?.version).toBe(2);
					expect(result.suites[0]?.passToPass).toContain("test_calc.py::test_existing");
					expect(result.task?.evidence.find((e) => e.pytest)?.pytest).toMatchObject({ passed: 2, failed: 0 });
				} else {
					expect(result.blocked).toBe("MA4_GENERATED_SOURCE_REJECTED");
					expect(result.task?.task.status).toBe("paused");
					expect(result.task?.lastCheckpoint?.taskRevision).toBe(result.task?.task.revision);
					expect(sequence).toBe(4);
					expect(result.suites).toHaveLength(0);
					expect(result.changes).toHaveLength(0);
					expect(progress.join(" ")).toMatch(/COMPARISON.*剩余修订 0/);
					await expect(runProductTask({ ...options, resume: result.taskId })).rejects.toThrow();
					expect(sequence).toBe(4);
				}
				return;
			}
			if (mode === "read-repeat" || mode === "read-pages") {
				expect(testing).toBe(mode === "read-repeat" ? 4 : 5);
				expect(sequence).toBe(5 + testing);
				expect(result.budget.requestsStarted).toBe(sequence);
				expect(result.budget.limits.maxRequests).toBe(14);
				expect(result.task?.task.status, JSON.stringify(progress)).toBe("completed");
				expect(wire[4]).not.toContain("Repeated complete reads");
				expect(wire[5].includes("Repeated complete reads")).toBe(mode === "read-repeat");
				expect(wire.at(-1)).not.toContain("Repeated complete reads");
				return;
			}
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
				if (mode === "preparation-budget") expect(progress.join(" ")).toMatch(/generation.*需要 3 次.*剩余 2 次/);
				expect(progress.join(" ")).toContain("审查");
				expect(result.suites).toHaveLength(0);
				expect(result.changes).toHaveLength(0);
				return;
			}
			if (mode.startsWith("truncated-")) {
				const cut = result.budget.requestOutcomes.find((o) => o.modelStopReason === "length");
				expect(cut?.actualMaxTokens).toBe(high ? 8192 : 2048);
				if (high) {
					expect(cut).toMatchObject({ sawReasoning: true, sawVisibleText: false, visibleTextTokens: 0 });
					expect(testing).toBe(2);
					expect(JSON.stringify([wire, progress, result.budget])).not.toContain("private-cut");
				}
				expect(result.budget.requestsStarted).toBe(sequence);
				expect(result.budget.limits.maxTotalTokens).toBe(high ? 240_000 : 50_000);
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
			if (dispute) {
				expect(result.blocked, JSON.stringify(progress)).toBe("TASK_TEST_DISPUTE");
				expect(result.task?.task.status).toBe("paused");
				expect(result.suites[0]?.version).toBe(1);
				expect(readFileSync(join(result.workspace, result.suites[0]!.files[0]!.path), "utf8")).toBe(source);
				expect(progress.join(" ")).toContain("test_increment");
				expect(result.dispute).toMatchObject({ suiteHash: result.suites[0]!.suiteId, failedAttempts: 2, actual: "3", expected: "2" });
				const denied = mode === "dispute-denied";
				expect(reviews).toHaveLength(denied ? 0 : 1);
				expect(sequence).toBe(denied ? 7 : 8);
				expect(result.budget.requestOutcomes.filter(o => o.reservationDiagnostics.stage === "diagnosis")).toHaveLength(denied ? 0 : 1);
				if (denied || mode === "dispute-invalid") {
					expect(result.dispute?.review).toBeUndefined();
					expect(progress.join(" ")).toContain(denied ? "复核未完成 GATEWAY_FUTURE_REQUEST_BUDGET" : "复核未完成 MA4_REVIEW_INVALID");
					return;
				}
				const review = reviews[0]!;
				expect(review.tools ?? []).toHaveLength(0);
				expect(JSON.stringify(review.messages)).not.toContain("return n");
				expect(JSON.stringify(review.messages)).not.toContain("preparing a pytest suite");
				expect(JSON.stringify(review.messages)).toContain("test_increment");
				expect(result.dispute?.review?.decision).toBe(mode === "dispute" ? "accept" : mode.slice(8));
				return;
			}
			if (mode === "progress-stop") {
				expect(result.task?.task.status, JSON.stringify(progress)).toBe("completed");
				expect(result.task?.steps[0]?.verificationStatus).toBe("passed");
				expect(sequence).toBe(8);
				return;
			}
			if (mode === "repeat-read") {
				expect(result.blocked).toBe("TASK_NO_PROGRESS");
				expect(sequence).toBe(7);
				return;
			}
			if (mode === "early-stop") {
				expect(wire[4]).toContain("TASK_CONTINUE_STEP");
				expect(wire[4]).not.toContain("Final review.");
				expect(wire[4]).toContain("Remaining requests: 4");
				expect(result.task?.task.status).toBe("completed");
				expect(result.task?.steps[0]?.verificationStatus).toBe("passed");
				expect(sequence).toBe(7);
				return;
			}
			if (mode === "no-progress") {
				expect(result.task?.task.status, JSON.stringify(progress)).toBe("paused");
				expect(result.blocked).toBe("TASK_NO_PROGRESS");
				expect(wire.join(" ")).toContain("TASK_NO_PROGRESS");
				expect(sequence).toBe(6);
				expect(result.changes).toHaveLength(0);
				return;
			}
			if (mode === "resume") {
				expect(result.task?.task.status).toBe("paused");
				expect(result.blocked).toBe("TASK_INCOMPLETE_STEP");
				const suiteId = result.suites[0]?.suiteId;
				const configPath = join(agentDir, "pi-enhanced.json");
				const saved = readFileSync(configPath, "utf8");
				const calls = sequence;
				writeFileSync(configPath, JSON.stringify({
					modules: { "task-manager": { mode: "v2", modelPlanTool: true, multiAgentTokenBudget: true, modelProfile: "flash-high" } },
					budget: {tier:"premium"},
				}));
				await expect(runProductTask({ ...options, resume: result.taskId })).rejects.toThrow("TASK_WORKSPACE_CHANGED");
				expect(sequence).toBe(calls);
				writeFileSync(configPath, saved);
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
				const requests = wire.filter(w => w.includes("preparing a pytest suite"));
				expect(requests).toHaveLength(2);
				for (const [i, scope] of ["Fix calc", "Check another value"].entries()) {
					expect(requests[i]).toContain(options.goal);
					expect(requests[i]).toContain(scope);
					expect(requests[i]).not.toContain("Increment two");
				}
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
				for (const request of [wire[2]!, wire[3]!]) {
					expect(request).toContain(options.goal);
					expect(request).not.toContain("Invented constraint: reject zero");
				}
				expect(result.suites[0]!.criteria[0]!.text).toBe(options.goal);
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
