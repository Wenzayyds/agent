import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { expect, it } from "vitest";
import { createHarness, getMessageText } from "../../../coding-agent/test/suite/harness.ts";
import { createTaskManagerExtension } from "../../src/task-manager/extension.ts";
import { TASK_V2_TOOL } from "../../src/task-manager/v2.ts";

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
