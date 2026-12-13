import { createHash } from "node:crypto";
import {
	isPytestConfig,
	isPytestSupportFile,
	type PytestConfig,
	type PytestEvidence,
	type PytestResult,
} from "../sandbox/pytest.ts";
import { MAX_GENERATED_CASES } from "../sandbox/pytest-quality.ts";
import { digest } from "./protocol.ts";

export interface AcceptanceCriterion {
	id: string;
	text: string;
}
export interface GeneratedPytest {
	content: string;
	criteria: AcceptanceCriterion[];
	mapping: Record<string, string>;
}
const idPattern = /^[a-z][a-z0-9_]{0,47}$/;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

function requireValid(valid: unknown, reason: string): asserts valid {
	if (!valid) throw new Error("MA4_" + reason);
}
function object(value: unknown): value is Record<string, unknown> {
	return (
		!!value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		[null, Object.prototype].includes(Object.getPrototypeOf(value))
	);
}
function exactKeys(row: Record<string, unknown>, allowed: string[]) {
	return Object.keys(row).every((key) => allowed.includes(key));
}
function criteriaOf(raw: unknown): AcceptanceCriterion[] {
	requireValid(Array.isArray(raw) && raw.length > 0 && raw.length <= 24, "CRITERIA_INVALID");
	const ids = new Set<string>();
	return raw.map((row: unknown) => {
		requireValid(
			object(row) &&
				exactKeys(row, ["id", "text", "basis"]) &&
				typeof row.id === "string" &&
				idPattern.test(row.id) &&
				!ids.has(row.id) &&
				typeof row.text === "string" &&
				row.text.trim().length > 0 &&
				row.text.length <= 512,
			"CRITERIA_INVALID",
		);
		ids.add(row.id);
		return { id: row.id, text: row.text };
	});
}
export interface TestArtifactDraft {
	path: string;
	source: "provided" | "existing" | "generated";
	content: string;
	mapping?: Record<string, string>;
}
export interface SuiteDraft {
	taskId: string;
	version: number;
	intent: "bug" | "feature" | "coverage";
	criteria: AcceptanceCriterion[];
	files: TestArtifactDraft[];
	policy: PytestConfig;
}

export function freezeTestSuite(draft: SuiteDraft, baseline: PytestEvidence, result: PytestResult) {
	const { taskId, version, intent, policy } = draft;
	requireValid(taskId && Number.isSafeInteger(version) && version > 0 && isPytestConfig(policy), "SUITE_INVALID");
	const criteria = criteriaOf(draft.criteria);
	requireValid(
		draft.files.length > 0 &&
			policy.tests.every((target) => draft.files.some((f) => f.path === target.split("::")[0])) &&
			draft.files.every((file) => policy.tests.some((t) => t.split("::")[0] === file.path)) &&
			new Set(draft.files.map((f) => f.path)).size === draft.files.length,
		"SUITE_TARGET_MISMATCH",
	);
	const ids = baseline.comparison;
	requireValid(
		ids?.complete &&
			ids.assertionsChecked === true &&
			ids.tests.length > 0 &&
			new Set(ids.tests).size === ids.tests.length &&
			baseline.files.size === policy.files.length &&
			policy.files.every((f) => baseline.files.has(f)) &&
			digest(baseline.targets) === digest(policy.tests) &&
			digest(result.targets) === digest(policy.tests) &&
			baseline.status === result.status &&
			(result.status === "passed" || result.status === "failed") &&
			result.exitCode === (result.status === "passed" ? 0 : 1) &&
			result.failed === Object.keys(ids.failures).length &&
			result.failed > 0 === (result.status === "failed") &&
			result.passed === ids.tests.length - result.failed,
		"BASELINE_INCOMPLETE",
	);
	requireValid(
		Object.keys(ids.failures).every((k) => ids.tests.includes(k)),
		"BASELINE_INCOMPLETE",
	);
	const mapped = new Map<string, string>();
	const files = draft.files.map((file) => {
		const fileHash = sha(file.content);
		requireValid(fileHash === baseline.files.get(file.path), "FILE_CHANGED");
		const mapping = file.mapping ?? {};
		if (file.source === "generated") {
			const nodes = ids.tests.filter((n) => n.startsWith(file.path + "::"));
			requireValid(
				nodes.length > 0 &&
					nodes.length <= MAX_GENERATED_CASES &&
					Buffer.byteLength(file.content) <= 65536 &&
					ids.checkedSources?.includes(file.path) &&
					nodes.every((n) => Object.hasOwn(mapping, n.slice(file.path.length + 2))),
				"GENERATED_SOURCE_UNVERIFIED",
			);
		}
		for (const [name, criterionId] of Object.entries(mapping)) {
			const key = file.path + "::" + name;
			requireValid(ids.tests.includes(key) && criteria.some((c) => c.id === criterionId), "MAPPING_INVALID");
			mapped.set(key, criterionId);
		}
		return {
			path: file.path,
			source: file.source,
			content: file.content,
			sha256: fileHash,
			mapping: { ...mapping },
		};
	});
	requireValid(
		criteria.every((c) => Array.from(mapped.values()).includes(c.id)),
		"UNTESTED_CRITERION",
	);
	const failed = Object.keys(ids.failures);
	const generatedPaths = new Set(files.filter((f) => f.source === "generated").map((f) => f.path));
	requireValid(
		failed.every((node) => !generatedPaths.has(node.split("::")[0]!) || ids.assertionNodes?.includes(node)),
		"GENERATED_EXECUTION_ERROR",
	);
	const failToPass = failed.filter((n) => mapped.has(n)).sort();
	requireValid(
		intent !== "bug" || (failToPass.length > 0 && failToPass.some((node) => ids.assertionNodes?.includes(node))),
		"BUG_NOT_REPRODUCED",
	);
	const sourceVersions = Object.fromEntries(
		[...baseline.files].filter(([path]) => !files.some((f) => f.path === path)).sort(),
	);
	const body = {
		format: 2 as const,
		taskId,
		version,
		intent,
		frozen: true as const,
		criteriaVersion: digest(criteria),
		criteria,
		files,
		sourceVersions,
		policy: structuredClone(policy),
		baseline: {
			status: result.status,
			exitCode: result.exitCode,
			passed: result.passed,
			failed: result.failed,
			assertionFailuresOnly: result.assertionFailuresOnly === true,
			scope: ids.scope,
			collection: [...ids.tests].sort(),
			failures: { ...ids.failures },
		},
		failToPass,
		passToPass: ids.tests.filter((n) => !Object.hasOwn(ids.failures, n)).sort(),
		preexistingFailures: failed.filter((n) => !mapped.has(n)).sort(),
	};
	return { ...body, suiteId: digest(body) };
}
export type FrozenTestSuite = ReturnType<typeof freezeTestSuite>;

export function verifyFrozenSuite(
	suite: FrozenTestSuite,
	taskId: string,
	versions: ReadonlyMap<string, string>,
	policy: PytestConfig,
): boolean {
	if (!suite || typeof suite !== "object" || !Array.isArray(suite.files)) return false;
	const { suiteId, ...body } = suite;
	return (
		suite.format === 2 &&
		suite.frozen === true &&
		suite.taskId === taskId &&
		digest(body) === suiteId &&
		digest(policy) === digest(suite.policy) &&
		policy.files.every(
			(path) =>
				!isPytestSupportFile(path, policy.tests) ||
				!(path in suite.sourceVersions) ||
				versions.get(path) === suite.sourceVersions[path],
		) &&
		suite.files.every(
			(f) => typeof f.content === "string" && sha(f.content) === f.sha256 && versions.get(f.path) === f.sha256,
		)
	);
}

/** Judge the trusted local executor receipt against the frozen suite and a fresh host snapshot. */
export function gradeFrozenSuite(
	suite: FrozenTestSuite,
	taskId: string,
	currentFiles: ReadonlyMap<string, string>,
	policy: PytestConfig,
	evidence: PytestEvidence,
	result: PytestResult,
): { verified: true; preexistingFailures: string[] } | { verified: false; reason: string } {
	if (
		!verifyFrozenSuite(suite, taskId, currentFiles, policy) ||
		evidence.files.size !== currentFiles.size ||
		![...currentFiles].every(([path, hash]) => evidence.files.get(path) === hash)
	)
		return { verified: false, reason: "STALE_SNAPSHOT" };
	const observed = evidence.comparison;
	if (
		!observed?.complete ||
		suite.files.some((f) => f.source === "generated" && !observed.checkedSources?.includes(f.path)) ||
		observed.assertionsChecked !== true ||
		observed.scope !== suite.baseline.scope ||
		digest([...observed.tests].sort()) !== digest(suite.baseline.collection) ||
		digest(result.targets) !== digest(suite.policy.tests) ||
		digest(evidence.targets) !== digest(suite.policy.tests)
	)
		return { verified: false, reason: "COLLECTION_CHANGED" };
	const failures = Object.keys(observed.failures);
	const status = failures.length ? "failed" : "passed";
	if (
		result.status !== status ||
		evidence.status !== status ||
		result.exitCode !== (failures.length ? 1 : 0) ||
		result.failed !== failures.length ||
		result.passed !== observed.tests.length - failures.length
	)
		return { verified: false, reason: "EXECUTION_INCOMPLETE" };
	for (const node of failures) {
		if (
			!suite.preexistingFailures.includes(node) ||
			!observed.failures[node] ||
			observed.failures[node] !== suite.baseline.failures[node]
		)
			return { verified: false, reason: "TARGET_OR_REGRESSION_FAILED" };
	}
	return { verified: true, preexistingFailures: failures.sort() };
}
