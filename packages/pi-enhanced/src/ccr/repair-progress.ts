import type { PytestEvidence } from "../sandbox/pytest.ts";

type Comparison = NonNullable<PytestEvidence["comparison"]>;
type Observation = Pick<
	PytestEvidence,
	"status" | "canRunAgain" | "comparison" | "remainingRuns" | "remainingMs" | "verificationMs"
>;
type Progress = "improved" | "stalled" | "mixed" | "regressed" | "unknown";

export function comparePytest(before?: Comparison, after?: Comparison): Progress {
	if (!before?.complete || !after?.complete || before.scope !== after.scope) return "unknown";
	const tests = new Set(before.tests);
	if (
		!tests.size ||
		tests.size !== before.tests.length ||
		new Set(after.tests).size !== tests.size ||
		tests.size !== after.tests.length ||
		!after.tests.every((id) => tests.has(id))
	)
		return "unknown";
	const removed = Object.keys(before.failures).some((id) => !Object.hasOwn(after.failures, id));
	const added = Object.keys(after.failures).some((id) => !Object.hasOwn(before.failures, id));
	if (added) return removed ? "mixed" : "regressed";
	if (removed) return "improved";
	const failures = Object.entries(before.failures);
	return failures.length && failures.every(([id, sig]) => sig && sig === after.failures[id]) ? "stalled" : "unknown";
}

export interface RepairState {
	failures: number;
	target?: string;
	failedVersions: readonly string[];
	previous?: Comparison;
	previousVersion?: string;
}

export const initialRepairState: RepairState = { failures: 0, failedVersions: [] };

export function assessPytest(
	state: RepairState,
	evidence: Observation,
	version: string,
	target: string,
	hasRepair: boolean,
) {
	const previous = state.target === target ? state.previous : undefined;
	const progress =
		evidence.status === "failed" || evidence.status === "passed"
			? comparePytest(previous, evidence.comparison)
			: "unknown";
	const result = (next: RepairState, reason: string, eligible = false) => ({
		state: next,
		eligible,
		reason,
		progress,
		target,
		version,
		previousVersion: previous ? state.previousVersion : undefined,
		evidence: evidence.comparison,
		remainingRuns: evidence.remainingRuns,
		remainingMs: evidence.remainingMs,
	});
	if (evidence.status === "passed") return result(initialRepairState, "pytest_passed");
	if (evidence.status !== "failed") return result(state, evidence.status);
	if (!hasRepair || state.failedVersions.includes(version)) {
		const baseline = !hasRepair && !state.failures && evidence.comparison;
		return result(
			baseline ? { ...state, target, previous: evidence.comparison, previousVersion: version } : state,
			"no_new_repair",
		);
	}
	const failures = state.target === target ? state.failures + 1 : 1;
	const next = {
		failures,
		target,
		failedVersions: [...state.failedVersions, version],
		previous: evidence.comparison,
		previousVersion: version,
	};
	if (!evidence.canRunAgain || (evidence.remainingMs ?? Infinity) < (evidence.verificationMs ?? 0))
		return result(next, "pytest_limit");
	if (progress === "improved") return result(next, "repair_improved");
	if (failures === 1 && evidence.remainingRuns === 1 && (progress === "stalled" || progress === "regressed" || progress === "mixed"))
		return result(next, "last_verification_opportunity", true);
	return failures >= 2 ? result(next, "repeated_failure", true) : result(next, "first_repair_failure");
}
