import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { storedBudget } from "../../benchmarks/real-agent/budget-persistence.ts";
import { createProjectScope } from "../../src/memory/project-scope.ts";
import { createRoleIdentity } from "../../src/multi-local/roles.ts";
import { TaskProvider, createTaskStorageScope } from "../../src/task-manager/provider.ts";
import { TaskService } from "../../src/task-manager/service.ts";
import {
	close,
	dockerImageAvailable,
	startStubProvider,
	textSse,
	toolCallSse,
	toolCallsSse,
} from "../fixtures/runner-support.ts";

interface Message {
	role: string;
	content?: string | { type: string; text?: string }[];
	tool_call_id?: string;
	reasoning_content?: string;
	tool_calls?: { id: string }[];
}
interface Body {
	messages: Message[];
	tools: { function: { name: string } }[];
}
const reasons = ["fixture deliberation A", "fixture deliberation B"];
const frozen = "FROZEN_FILE_EQ_239\n";
const hidden = "UNAUTHORIZED_DOCUMENT_328";
const branchMarker = "SIBLING_ONLY_AC23";
const oldPrompt = "Generate a plan using the source document.";
const revision =
	"Revise the supplied checkpoint draft.\n" + JSON.stringify({ draft: ["CRITERION_E21", "expected=37"] });
const diagnosis = "Diagnose the reported assertion failure on fixture.py. Received 2, expected 3.";
const line = (i: number) => "行" + i + " 阅读授权 " + "abcdefghij".repeat(8);
const withReasoning = (sse: string, marker: string) =>
	sse.replace('"tool_calls":[', '"reasoning_content":' + JSON.stringify(marker) + ',"tool_calls":[');

async function fixture(reply: (wire: Body[], root: string) => string) {
	const root = mkdtempSync(join(realpathSync.native(tmpdir()), "test-role-context-"));
	const work = join(root, "work"),
		directory = join(root, "agents");
	mkdirSync(work);
	mkdirSync(directory);
	writeFileSync(join(work, "notes.md"), Array.from({ length: 170 }, (_, i) => line(i + 1)).join("\n"));
	writeFileSync(join(work, "fixture.py"), frozen);
	writeFileSync(join(work, "private.md"), hidden);
	const wire: Body[] = [];
	const stub = await startStubProvider((body, res) => {
		wire.push(body as unknown as Body);
		res.writeHead(200, { "Content-Type": "text/event-stream" }).end(reply(wire, root));
	});
	const provider = new TaskProvider(createTaskStorageScope(createProjectScope({ cwd: work, agentDir: root }), root));
	const databasePath = provider.scope.databasePath;
	const id = new TaskService(provider, 4).create(
		"inspect",
		[{ title: "inspect", expectedOutcome: "checked", riskClass: "read_only" }],
		randomUUID(),
		null,
	).task.taskId;
	provider.close();
	const identity = createRoleIdentity(work, directory, "test");
	return {
		root,
		work,
		wire,
		identity,
		ledger: () => storedBudget({ databasePath, id }),
		async run(stage: "generation" | "revision" | "diagnosis", prompt: string, resume = false, draftHash?: string) {
			const child = fork(
				fileURLToPath(new URL("../fixtures/test-context-child.ts", import.meta.url)),
				[JSON.stringify({ root, databasePath, id, identity, url: stub.url, stage, prompt, resume, draftHash })],
				{ execArgv: ["--experimental-strip-types"], stdio: ["ignore", "ignore", "inherit", "ipc"] },
			);
			const output = once(child, "message"),
				finished = once(child, "exit");
			try {
				const [report] = await Promise.race([
					output,
					finished.then(([code]) => {
						throw Error("child exited " + code);
					}),
				]);
				expect((await finished)[0]).toBe(0);
				return report as { pid: number; tools: string[]; answer?: string; error?: string };
			} finally {
				if (child.exitCode === null && child.signalCode === null) child.kill();
			}
		},
		dispose: async () => {
			await close(stub.server);
			rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
		},
	};
}
function plainText(message?: Message) {
	return typeof message?.content === "string"
		? message.content
		: (message?.content?.map((block) => block.text ?? "").join("") ?? "");
}
function toolResult(body: Body, id: string) {
	return plainText(body.messages.find((m) => m.role === "tool" && m.tool_call_id === id));
}
it.skipIf(!dockerImageAvailable())(
	"bounds Test reads, preserves open tool chains, and isolates resumed stages on the parent ledger",
	async () => {
		let offset = 0;
		const f = await fixture((wire) => {
			switch (wire.length) {
				case 1:
					return withReasoning(
						toolCallsSse(
							[
								{ name: "read", args: { path: "notes.md" } },
								{ name: "read", args: { path: "private.md" } },
							],
							101,
							8,
							true,
						),
						reasons[0],
					);
				case 2: {
					const hint = toolResult(wire[1], "call-read-101-0");
					offset = Number(/offset\s*[=:]\s*(\d+)/i.exec(hint)?.[1] ?? 66);
					return withReasoning(
						toolCallsSse(
							[
								{ name: "read", args: { path: "notes.md", offset, limit: 2 } },
								{
									name: "edit",
									args: { path: "fixture.py", edits: [{ oldText: frozen, newText: "altered" }] },
								},
							],
							102,
							9,
							true,
						),
						reasons[1],
					);
				}
				case 3:
					return textSse("Generation complete.", 103, 3);
				case 4:
					return textSse("Revision complete.", 104, 4);
				default:
					return textSse("Diagnosis complete.", 105, 5);
			}
		});
		try {
			const first = await f.run("generation", oldPrompt);
			expect(first.answer, first.error).toBe("Generation complete.");
			expect(f.wire).toHaveLength(3);
			const [request, second, third] = f.wire;
			expect(request.tools.map((t) => t.function.name)).toEqual(["read"]);
			const firstPage = toolResult(second, "call-read-101-0");
			expect(firstPage).toContain(line(1));
			expect(firstPage).not.toContain(line(offset));
			expect(firstPage).toMatch(/offset/i);
			expect(firstPage.length).toBeLessThan(6000);
			expect(toolResult(second, "call-read-101-1")).toMatch(/outside the configured Sandbox scope|denied/i);
			expect(toolResult(third, "call-read-102-0")).toContain(line(offset) + "\n" + line(offset + 1));
			expect(toolResult(third, "call-read-102-0")).not.toContain(line(offset + 2));
			expect(third.messages.filter((m) => m.tool_calls?.length).map((m) => m.reasoning_content)).toEqual(reasons);
			for (const body of [second, third]) {
				const called = body.messages.flatMap((m) => m.tool_calls?.map((t) => t.id) ?? []);
				expect(body.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual(called);
			}
			expect(readFileSync(join(f.work, "fixture.py"), "utf8")).toBe(frozen);
			const checkpoint = f.ledger()!;
			expect(checkpoint.requestsCompleted).toBe(3);
			const directory = join(f.root, "agents", "test");
			const manager = SessionManager.open(join(directory, f.identity.sessionFile), directory, f.work);
			const leaf = manager.getLeafId()!;
			manager.appendMessage({ role: "user", content: branchMarker, timestamp: Date.now() });
			const previous = manager.getBranch().findLast((e) => e.type === "message" && e.message.role === "assistant");
			if (previous?.type !== "message" || previous.message.role !== "assistant")
				throw Error("Missing generation response");
			manager.appendMessage({ ...previous.message, content: [{ type: "text", text: branchMarker }] });
			manager.branch(leaf);
			manager.appendCustomEntry("fixture-active-branch", { active: true });
			const next = await f.run(
				"revision",
				revision,
				true,
				createHash("sha256").update("Generation complete.").digest("hex"),
			);
			const last = await f.run("diagnosis", diagnosis, true);
			expect(next.answer, next.error).toBe("Revision complete.");
			expect(last.answer, last.error).toBe("Diagnosis complete.");
			expect(new Set([first.pid, next.pid, last.pid]).size).toBe(3);
			expect(f.wire).toHaveLength(5);
			for (const [index, prompt] of [
				[3, revision],
				[4, diagnosis],
			] as const) {
				const messages = f.wire[index].messages;
				expect(messages.some((m) => m.role === "user" && plainText(m) === prompt)).toBe(true);
				for (const discarded of [branchMarker, ...reasons, oldPrompt, line(1)])
					expect(JSON.stringify(messages)).not.toContain(discarded);
			}
			expect(JSON.stringify(f.wire[4])).not.toContain("CRITERION_E21");
			expect(JSON.stringify(f.wire)).not.toContain(hidden);
			expect(f.wire.every((b) => b.tools.map((t) => t.function.name).join() === "read")).toBe(true);
			const stale = await f.run("revision", "Check latest result.", true, createHash("sha256").update(branchMarker).digest("hex"));
			expect(stale.error).toBeTruthy();
			expect(f.wire).toHaveLength(5);
			const ledger = f.ledger()!;
			expect(ledger).toMatchObject({
				requestsStarted: 5,
				requestsCompleted: 5,
				reservedCostUsd: 0,
				reservedTokens: 0,
			});
			expect(ledger.requestOutcomes.slice(0, 3)).toEqual(checkpoint.requestOutcomes);
			const restored = await f.run(
				"revision",
				"Check latest result.",
				true,
				createHash("sha256").update("Diagnosis complete.").digest("hex"),
			);
			expect(restored.error).toBeUndefined();
			expect(f.wire).toHaveLength(6);
			expect(f.ledger()?.requestOutcomes.slice(0, 5)).toEqual(ledger.requestOutcomes);
		} finally {
			await f.dispose();
		}
	},
	120000,
);

it.skipIf(!dockerImageAvailable())(
	"stops the open tool chain before its next dispatch when an earlier read is revoked",
	async () => {
		const f = await fixture((wire, root) => {
			if (wire.length === 1)
				return withReasoning(toolCallSse("read", { path: "notes.md", limit: 1 }, 61, 2), reasons[0]);
			if (wire.length === 2) {
				writeFileSync(join(root, "revoked"), "deny notes.md");
				return toolCallSse("read", { path: "fixture.py" }, 62, 2);
			}
			return textSse("Unexpected third dispatch.", 63, 2);
		});
		try {
			const result = await f.run("generation", oldPrompt);
			expect(f.wire).toHaveLength(2);
			expect(toolResult(f.wire[1], "call-read-61")).toContain(line(1));
			expect(result.error).toBeTruthy();
			expect(f.ledger()).toMatchObject({
				requestsStarted: 2,
				requestsCompleted: 2,
				reservedTokens: 0,
				reservedCostUsd: 0,
			});
		} finally {
			await f.dispose();
		}
	},
	60000,
);
