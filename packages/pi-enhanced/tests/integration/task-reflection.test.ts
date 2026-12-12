import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { expect, it } from "vitest";
import { createHarness, createTestUiContext, getMessageText } from "../../../coding-agent/test/suite/harness.ts";
import { createTaskManagerExtension } from "../../src/task-manager/extension.ts";
import { TASK_V2_TOOL } from "../../src/task-manager/v2.ts";

it("R17 R18 scopes V2 inspect and list, redacts untrusted output and needs no model or budget", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-inspect-"));
	writeFileSync(
		join(dir, "pi-enhanced.json"),
		JSON.stringify({ modules: { "task-manager": { mode: "v2", modelPlanTool: true } } }),
	);
	async function open(cwd: string) {
		const h = await createHarness({ cwd, extensionFactories: [createTaskManagerExtension({ agentDir: dir })] });
		const notices: string[] = [];
		h.settingsManager.setProjectTrusted(true);
		await h.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ notify: (m) => notices.push(m) }),
		});
		return {
			h,
			async invoke(cmd: string) {
				await h.session.prompt("/enhanced-task-" + cmd);
				return notices.at(-1)!;
			},
		};
	}
	const project = mkdtempSync(join(tmpdir(), "pi-view-"));
	const a = await open(project),
		b = await open(project),
		other = await open(dir);
	try {
		const title = "Danger\u001b[31m API_KEY=do-not-display " + "x".repeat(3200);
		const created = JSON.parse(
			await a.invoke(
				"create " +
					JSON.stringify({
						goal: "Inspect",
						steps: [{ title, expectedOutcome: "Explain", validation: { kind: "none" } }],
					}),
			),
		);
		const inspect = "inspect " + created.task.taskId;
		const raw = await a.invoke(inspect);
		expect(raw).not.toContain("do-not-display");
		expect(JSON.parse(raw)).toMatchObject({
			task: { revision: 1 },
			progress: { completed: 0, total: 1, finalVerification: "not_required" },
			budget: null,
			steps: [{ verificationStatus: "not_required" }],
		});
		expect(JSON.parse(raw).steps[0].title.length).toBeLessThan(180);
		expect(JSON.parse(raw).steps[0].title).not.toContain("\u001b");
		expect(await a.invoke(inspect)).toBe(raw);
		expect(await b.invoke(inspect)).not.toContain("Danger");
		expect(await b.invoke("list")).not.toContain(created.task.taskId);
		expect(await b.invoke("recovery-list")).not.toContain(created.task.taskId);
		expect(await b.invoke("evidence " + created.task.taskId + " " + created.steps[0].stepId)).toContain(
			"TASK_NOT_FOUND",
		);
		expect(await other.invoke(inspect)).not.toContain("Danger");
		expect(a.h.session.messages.filter((m) => m.role === "assistant")).toHaveLength(0);
	} finally {
		for (const { h } of [a, b, other]) {
			await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			h.cleanup();
		}
		for (const p of [project, dir]) rmSync(p, { recursive: true, force: true });
	}
});

it("reviews an incomplete plan once, reports unverified steps and leaves simple follow-ups alone", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-review-session-"));
	writeFileSync(
		join(agentDir, "pi-enhanced.json"),
		JSON.stringify({ modules: { "task-manager": { mode: "v2", modelPlanTool: true } } }),
	);
	const harness = await createHarness({ extensionFactories: [createTaskManagerExtension({ agentDir })] });
	try {
		harness.settingsManager.setProjectTrusted(true);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(TASK_V2_TOOL, {
						change: {
							action: "create",
							goal: "Repair the report",
							steps: [{ id: "report", title: "Report", expectedOutcome: "Correct totals" }],
						},
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Draft ready."),
			fauxAssistantMessage("The change and tests are both unverified."),
		]);
		await harness.session.prompt("Repair the incorrect report and check the totals.");
		const reviews = () =>
			harness.sessionManager
				.getBranch()
				.filter((e) => e.type === "custom_message" && e.customType === "enhanced-task-reflection");
		expect(reviews()).toHaveLength(1);
		expect(reviews()[0]).toMatchObject({
			details: { steps: [{ status: "running", currentPytest: false }], operations: [] },
		});
		expect(getMessageText(harness.session.messages.at(-1))).toContain("both unverified");
		harness.setResponses([fauxAssistantMessage("The report groups rows.")]);
		await harness.session.prompt("What does the report do?");
		expect(reviews()).toHaveLength(1);
		expect(getMessageText(harness.session.messages.at(-1))).toBe("The report groups rows.");
		const forbidden = join(harness.tempDir, "unexpected-write.txt");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(TASK_V2_TOOL, {
						change: {
							action: "create",
							goal: "Review a second repair",
							steps: [{ id: "second", title: "Delivery", expectedOutcome: "Checked" }],
						},
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Ready for review."),
			fauxAssistantMessage([fauxToolCall("write", { path: forbidden, content: "unexpected" })], {
				stopReason: "toolUse",
			}),
		]);
		await harness.session.prompt("Review the second repair.");
		expect(reviews()).toHaveLength(2);
		expect(existsSync(forbidden)).toBe(false);
		const writeResult = harness.session.messages.findLast((m) => m.role === "toolResult" && m.toolName === "write");
		expect(writeResult).toMatchObject({ isError: true });
		expect(getMessageText(writeResult)).toBe("Operation aborted");
		expect(harness.eventsOfType("agent_settled").at(-1)).toMatchObject({ aborted: true });
	} finally {
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("offers trusted V2 planning without run_tests and exposes the isolated product command", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-plan-no-targets-"));
	writeFileSync(
		join(agentDir, "pi-enhanced.json"),
		JSON.stringify({ modules: { "task-manager": { mode: "v2", modelPlanTool: true } } }),
	);
	const harness = await createHarness({ extensionFactories: [createTaskManagerExtension({ agentDir })] });
	try {
		harness.settingsManager.setProjectTrusted(true);
		await harness.session.bindExtensions({});
		expect(harness.session.getActiveToolNames()).not.toContain("run_tests");
		expect(harness.session.extensionRunner.getCommand("enhanced-task-run")).toBeDefined();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(TASK_V2_TOOL, {
						change: {
							action: "create",
							goal: "Read and explain",
							steps: [{ id: "a", title: "Read", expectedOutcome: "Notes", verification: "none" }],
						},
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Unfinished"),
			fauxAssistantMessage("Unverified"),
		]);
		await harness.session.prompt("Analyze the project structure.");
		const result = harness.session.messages.find((m) => m.role === "toolResult" && m.toolName === TASK_V2_TOOL);
		expect(getMessageText(result)).toContain("not_required");
		const plan = JSON.parse(getMessageText(result));
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(TASK_V2_TOOL, {
						change: {
							action: "advance",
							taskId: plan.task.taskId,
							stepId: plan.steps[0].stepId,
							revision: plan.task.revision,
							status: "completed",
						},
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Analysis is complete. No tests were requested."),
			fauxAssistantMessage("No independent validation."),
		]);
		await harness.session.prompt("Finish the analysis step.");
		const last = harness.session.messages.findLast((m) => m.role === "toolResult" && m.toolName === TASK_V2_TOOL);
		expect(JSON.parse(getMessageText(last))).toMatchObject({
			task: { status: "completed" },
			steps: [{ status: "completed", verificationStatus: "not_required" }],
		});
		expect(harness.session.messages.some((m) => m.role === "toolResult" && m.toolName === "run_tests")).toBe(false);
		writeFileSync(
			join(agentDir, "pi-enhanced.json"),
			JSON.stringify({ modules: { "task-manager": { mode: "v1", enabled: true } } }),
		);
		const other = await createHarness({
			cwd: harness.session.extensionRunner.createCommandContext().cwd,
			extensionFactories: [createTaskManagerExtension({ agentDir })],
		});
		try {
			other.settingsManager.setProjectTrusted(true);
			const notices: string[] = [];
			await other.session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({ notify: (m) => notices.push(m) }),
			});
			await other.session.prompt("/enhanced-task-evidence " + plan.task.taskId + " " + plan.steps[0].stepId);
			expect(notices.at(-1)).toContain("TASK_NOT_FOUND");
		} finally {
			await other.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			other.cleanup();
		}
	} finally {
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it.each(["untrusted", "disabled", "v1"] as const)("does not expose the product or plan tool when %s", async (mode) => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-task-auth-"));
	writeFileSync(
		join(agentDir, "pi-enhanced.json"),
		JSON.stringify({
			modules: {
				"task-manager": { mode: mode === "disabled" ? "off" : mode === "v1" ? "v1" : "v2", modelPlanTool: true },
			},
		}),
	);
	const harness = await createHarness({ extensionFactories: [createTaskManagerExtension({ agentDir })] });
	try {
		harness.settingsManager.setProjectTrusted(mode !== "untrusted");
		await harness.session.bindExtensions({});
		expect(harness.session.extensionRunner.getCommand("enhanced-task-run")).toBeUndefined();
		expect(harness.session.getActiveToolNames()).not.toContain(TASK_V2_TOOL);
		if (mode === "v1") expect(harness.session.extensionRunner.getCommand("enhanced-task-create")).toBeDefined();
	} finally {
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
		rmSync(agentDir, { recursive: true, force: true });
	}
});
