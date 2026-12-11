import { createHash } from "node:crypto";
import type { EvidenceCandidate, EvidenceCell, EvidencePlan } from "./evidence-judge.ts";

/** Session-local, bounded reuse of model judgments. Each caller supplies its current authorization check. */
export class EvidenceDecisionCache {
	private readonly decisions = new Map<string, Promise<EvidenceCell[]>>();

	async judge(
		scope: string,
		plan: EvidencePlan,
		rows: readonly EvidenceCandidate[],
		check: () => void,
		evaluate: () => Promise<EvidenceCell[]>,
	): Promise<EvidenceCell[]> {
		const key = createHash("sha256").update(JSON.stringify([scope, plan, rows])).digest("hex");
		let decision = this.decisions.get(key);
		try {
			check();
			if (!decision) {
				decision = evaluate();
				if (this.decisions.size >= 16) this.decisions.delete(this.decisions.keys().next().value!);
				this.decisions.set(key, decision);
			}
			const cells = await decision;
			check();
			return cells;
		} catch (error) {
			if (this.decisions.get(key) === decision) this.decisions.delete(key);
			throw error;
		}
	}
}
