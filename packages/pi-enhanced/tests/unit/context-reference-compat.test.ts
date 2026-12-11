import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished } from "vitest";
import { createHarness } from "../../../coding-agent/test/suite/harness.ts";
import { CONTEXT_ORIGIN, contextOrigin, contextReferences, restoreContextPage } from "../../src/context/offload.ts";

it("matches the scanning host for paging, repeated call IDs, branch changes, invalid ranges and task binding", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ctx-reference-compat-"));
	const session = SessionManager.create(dir, dir);
	const harness = await createHarness({ cwd: dir, sessionManager: session });
	onTestFinished(() => {
		harness.cleanup();
		rmSync(dir, { recursive: true, force: true });
	});
	harness.settingsManager.setProjectTrusted(true);
	const ctx = harness.session.extensionRunner.createContext();
	const legacy = { ...ctx, sessionManager: new Proxy(ctx.sessionManager, {
		get(target, key) {
			if (key === "getHistoryState" || key === "getEntryAt") return undefined;
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) };
	const task = "active";
	const root = session.appendCustomEntry("fixture-root", {});
	const add = (text: string, timestamp: number) => {
		const content = [{ type: "text" as const, text }];
		session.appendCustomEntry(CONTEXT_ORIGIN, contextOrigin(content, 1, task, "shared", "read", root));
		return session.appendMessage({ role: "toolResult", toolCallId: "shared", toolName: "read", content, timestamp, isError: false });
	};
	const left = add("left evidence", 11);
	const [leftRef] = contextReferences(ctx, task);
	session.branch(root);
	const right = add("right evidence", 12);
	const [rightRef] = contextReferences(ctx, task);
	expect(rightRef).not.toEqual(leftRef);
	for (const [leaf, ref, other, body] of [[left, leftRef, rightRef, "left evidence"], [right, rightRef, leftRef, "right evidence"]]) {
		session.branch(leaf);
		expect(contextReferences(ctx, task)).toEqual(contextReferences(legacy, task));
		const first = restoreContextPage(ctx, task, ref, 0, 5);
		expect(first).toEqual(restoreContextPage(legacy, task, ref, 0, 5));
		const next = restoreContextPage(ctx, task, ref, first.nextOffset!, 100);
		expect(next).toEqual(restoreContextPage(legacy, task, ref, first.nextOffset!, 100));
		expect(first.text + next.text).toBe(body);
		for (const host of [ctx, legacy]) {
			expect(() => restoreContextPage(host, task, ref, body.length, 1)).toThrow("outside");
			expect(() => restoreContextPage(host, task, ref, 0, 4001)).toThrow("Invalid");
			expect(() => restoreContextPage(host, task, other)).toThrow("unavailable");
			expect(() => restoreContextPage(host, "other-task", ref)).toThrow("unavailable");
			expect(() => restoreContextPage(host, task, "v1:" + "0".repeat(64))).toThrow("unavailable");
			expect(() => restoreContextPage(host, task, "bogus")).toThrow("Invalid");
		}
	}
});
