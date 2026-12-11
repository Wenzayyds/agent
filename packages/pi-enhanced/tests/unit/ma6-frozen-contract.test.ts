import { digest, type DelegatedTask } from "../../src/multi-local/protocol.ts";
import { isMultiAgentPytestPolicy } from "../../src/multi-local/test-source.ts";
import { expect, it } from "vitest";
import { parseIntent, testIntent, remoteSuiteArtifact } from "../../src/multi-a2a/contract.ts";

const h = "a".repeat(64),
	u = "22222222-2222-2222-2222-222222222222";
const plain = {
	schemaVersion: 1,
	parentTaskId: u,
	subtaskId: u,
	operationId: h,
	attemptId: h,
	projectId: h,
	snapshot: { workspaceId: h, patchHash: h, testHash: h, policyHash: h },
	target: "tests/test_t.py",
	deadline: 10,
};
it("binds frozen identities without accepting paths, inline code or an invalid suite hash in intents", () => {
	expect(parseIntent(plain)).toEqual(plain);
	expect(parseIntent({ ...plain, suiteId: h })).toEqual({ ...plain, suiteId: h });
	expect(parseIntent({ ...plain, suiteId: "../state" })).toBeUndefined();
	expect(parseIntent({ ...plain, suiteId: h, code: "print(1)" })).toBeUndefined();
});
it("uses a digest reference for large files and returns bounded generated code and criterion mappings inline", () => {
	const suite = {
		suiteId: h,
		version: 1,
		criteriaVersion: h,
		criteria: [{ id: "goal", text: "clamps negatives" }],
		files: [
			{
				source: "generated",
				path: "scope/test_fix.py",
				sha256: h,
				content: "def test_clamp(): pass",
				mapping: { test_clamp: "goal" },
			},
		],
	} satisfies Parameters<typeof remoteSuiteArtifact>[0];
	expect(remoteSuiteArtifact(suite)).toMatchObject({
		suiteId: h,
		version: 1,
		inline: { criteria: suite.criteria, files: suite.files },
	});
	expect(
		remoteSuiteArtifact({ ...suite, files: [{ ...suite.files[0]!, content: "x".repeat(8192) }] }).inline,
	).toBeUndefined();
});

it("allows an empty target list for a Python project whose policy lists a config first", () => {
	const policy = { image: "sha256:" + h, tests: [], files: ["pytest.ini", "app.py"] };
	expect(isMultiAgentPytestPolicy(policy)).toBe(true);
	expect(isMultiAgentPytestPolicy({ ...policy, files: ["README.md"] })).toBe(false);
});
it("preserves the stored intent digest across JSON transport and validation", () => {
	const operation = { ...plain, scope: { projectId: h } } as unknown as DelegatedTask;
	for (const suite of [undefined, { suiteId: h }]) {
		const intent = testIntent(operation, plain.snapshot, plain.target, suite);
		expect(digest(parseIntent(JSON.parse(JSON.stringify(intent))))).toBe(digest(intent));
	}
});
