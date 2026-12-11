import { expect, it, vi } from "vitest";
import { EvidenceDecisionCache } from "../../src/memory/evidence-cache.ts";

it("shares a judgment only for the same authorized scope, plan and candidate snapshot", async () => {
	const cache = new EvidenceDecisionCache();
	const plan = { original: "question", uncertain: false, needs: [] };
	const rows = [{ id: "r", revision: 1, content: "old" }];
	const judge = vi.fn(async () => []);
	let allowed = true;
	const use = (batch = rows, scope = "session1") => cache.judge(scope, plan, batch, () => {
		if (!allowed) throw Error("withdrawn");
	}, judge);
	await Promise.all([use(), use()]);
	await use();
	expect(judge).toHaveBeenCalledTimes(1);
	allowed = false;
	await expect(use()).rejects.toThrow("withdrawn");
	allowed = true;
	await use([{ ...rows[0], revision: 2 }]);
	await use(rows, "session2");
	expect(judge).toHaveBeenCalledTimes(3);
});
it("discards failures so a subsequent independently authorized read can run", async () => {
	const cache = new EvidenceDecisionCache();
	const run = vi.fn().mockRejectedValueOnce(Error("invalid-response")).mockResolvedValueOnce([]);
	const call = () => cache.judge("s", {original: "q", uncertain: false, needs: []}, [], () => {}, run);
	await expect(call()).rejects.toThrow("invalid-response");
	await expect(call()).resolves.toEqual([]);
	expect(run).toHaveBeenCalledTimes(2);
});
