import { createHash } from "node:crypto";
import {
	isPytestSupportFile,
	isPytestConfig,
	type PytestConfig,
	type PytestEvidence,
	type PytestResult,
} from "../sandbox/pytest.ts";
import { qualityDraftBody } from "./draft-schema.ts";
import type { DraftQualityAudit } from "./draft-quality.ts";
import { digest } from "./protocol.ts";

export interface AcceptanceCriterion {
	id: string;
	text: string;
}
export interface GeneratedPytest {
	content: string;
	criteria: AcceptanceCriterion[];
	mapping: Record<string, string>;
	plan: unknown;
	quality?: DraftQualityAudit;
	requiresApi: boolean;
}
const idPattern = /^[a-z][a-z0-9_]{0,47}$/;
const namePattern = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const keywords = new Set(
	"False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield".split(
		" ",
	),
);
const exceptions = new Set(["ValueError", "TypeError", "KeyError", "IndexError", "ZeroDivisionError", "OverflowError"]);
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
// Only JSON data enters Python expressions. The model cannot supply a pytest hook or a Python statement.
function pythonLiteral(value: unknown, depth = 0): string {
	requireValid(depth <= 6, "LITERAL_TOO_DEEP");
	if (value === null) return "None";
	if (typeof value === "boolean") return value ? "True" : "False";
	if (typeof value === "string") {
		requireValid(value.length <= 2048, "LITERAL_TOO_LARGE");
		return JSON.stringify(value);
	}
	if (typeof value === "number") {
		requireValid(
			Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)),
			"LITERAL_INVALID",
		);
		return String(value);
	}
	if (Array.isArray(value)) {
		requireValid(value.length <= 32, "LITERAL_TOO_LARGE");
		return "[" + value.map((v) => pythonLiteral(v, depth + 1)).join(", ") + "]";
	}
	requireValid(object(value) && Object.keys(value).length <= 32, "LITERAL_INVALID");
	return (
		"{" +
		Object.entries(value)
			.map(([k, v]) => pythonLiteral(k, depth + 1) + ": " + pythonLiteral(v, depth + 1))
			.join(", ") +
		"}"
	);
}

export function generatePytest(raw: unknown, sourceFiles: readonly string[]): GeneratedPytest {
	requireValid(
		object(raw) &&
			exactKeys(raw, ["criteria", "cases"]) &&
			Array.isArray(raw.cases) &&
			raw.cases.length > 0 &&
			raw.cases.length <= 32,
		"TEST_PLAN_INVALID",
	);
	if (raw.cases.some(row => object(row) && Object.hasOwn(row, "quality")) ||
		(Array.isArray(raw.criteria) && raw.criteria.some(row => object(row) && Object.hasOwn(row, "basis"))))
		requireValid(qualityDraftBody.safeParse(raw).success, "QUALITY_PLAN_INVALID");
	const criteria = criteriaOf(raw.criteria);
	const mapping: Record<string, string> = {};
	const blocks: string[] = [];
	let requiresApi = false;
	for (const row of raw.cases) {
		requireValid(
			object(row) &&
				exactKeys(row, ["id", "criterionId", "module", "call", "args", "expected", "raises", "requireApi", "quality"]) &&
				typeof row.id === "string" &&
				idPattern.test(row.id) &&
				(row.requireApi === undefined || row.requireApi === true) &&
				typeof row.criterionId === "string" &&
				criteria.some((c) => c.id === row.criterionId),
			"CASE_INVALID",
		);
		const testName = "test_" + row.id;
		requireValid(!Object.hasOwn(mapping, testName), "DUPLICATE_CASE");
		requireValid(
			typeof row.module === "string" &&
				row.module.split(".").every((n) => namePattern.test(n) && !keywords.has(n)) &&
				sourceFiles.includes(row.module.replaceAll(".", "/") + ".py") &&
				typeof row.call === "string" &&
				namePattern.test(row.call) &&
				!keywords.has(row.call),
			"CALL_NOT_ALLOWED",
		);
		requireValid(
			Array.isArray(row.args) &&
				row.args.length <= 12 &&
				Object.hasOwn(row, "expected") !== Object.hasOwn(row, "raises"),
			"EXPECTED_RESULT_INVALID",
		);
		const call = "subject(" + row.args.map((v) => pythonLiteral(v)).join(", ") + ")";
		const lines = ["def " + testName + "():"];
		if (row.requireApi) {
			requiresApi = true;
			lines.push(
				"    import " + row.module + " as api",
				"    subject = getattr(api, " + pythonLiteral(row.call) + ", None)",
				"    assert callable(subject)",
			);
		} else lines.push("    from " + row.module + " import " + row.call + " as subject");
		if (Object.hasOwn(row, "expected")) lines.push("    assert " + call + " == " + pythonLiteral(row.expected));
		else {
			requireValid(typeof row.raises === "string" && exceptions.has(row.raises), "EXCEPTION_INVALID");
			lines.push(
				"    raised = False",
				"    try:",
				"        " + call,
				"    except " + row.raises + ":",
				"        raised = True",
				"    assert raised",
			);
		}
		mapping[testName] = row.criterionId;
		blocks.push(lines.join("\n"));
	}
	requireValid(
		criteria.every((c) => Object.values(mapping).includes(c.id)),
		"UNTESTED_CRITERION",
	);
	const content = blocks.join("\n\n\n") + "\n";
	requireValid(Buffer.byteLength(content) <= 64 * 1024, "GENERATED_FILE_TOO_LARGE");
	return { content, criteria, mapping, plan: structuredClone(raw), requiresApi };
}

export interface TestArtifactDraft {
	path: string;
	source: "provided" | "existing" | "generated";
	content: string;
	mapping?: Record<string, string>;
	plan?: unknown;
	quality?: DraftQualityAudit;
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
			const compiled = generatePytest(
				file.plan,
				policy.files.filter((p) => !draft.files.some((f) => f.path === p)),
			);
			requireValid(
				(!compiled.requiresApi || intent === "feature") &&
					compiled.content === file.content &&
					digest(mapping) === digest(compiled.mapping) &&
					compiled.criteria.every((c) => criteria.some((k) => k.id === c.id && k.text === c.text)),
				"TEST_PLAN_CHANGED",
			);
		}
		for (const [name, criterionId] of Object.entries(mapping)) {
			const key = file.path + "::" + name;
			requireValid(ids.tests.includes(key) && criteria.some((c) => c.id === criterionId), "MAPPING_INVALID");
			mapped.set(key, criterionId);
		}
		return {
			path: file.path, source: file.source, content: file.content, sha256: fileHash, mapping: { ...mapping },
			...(file.source === "generated" && file.quality && { quality: { ...file.quality, plan: file.plan } }),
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
