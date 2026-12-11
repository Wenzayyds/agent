import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { discoverTestSource } from "../../src/multi-local/test-source.ts";

const image = process.env.PI_TEST_PYTEST_IMAGE ?? "sha256:" + "a".repeat(64);
let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ma-discovery-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});
const policy = (files: string[], tests: string[] = []) => ({ image, files, tests });
function file(name: string, body = "def test_contract(): assert 1 + 1 == 2") {
	mkdirSync(dirname(join(root, name)), { recursive: true });
	writeFileSync(join(root, name), body);
	return name;
}
it("preserves explicit legacy node targets and refuses missing or unauthorized input", () => {
	const test = file("tests/test_a.py"),
		other = file("tests/test_b.py");
	const p = policy([test, other], [test + "::test_contract"]);
	expect(discoverTestSource(root, p, "provided").targets).toEqual(p.tests);
	expect(() => discoverTestSource(root, p, "provided", [other])).toThrow();
	expect(() => discoverTestSource(root, policy(["absent.py"], ["absent.py"]), "provided")).toThrow();
});
it("distinguishes missing validation from generation and keeps regressions", () => {
	const p = policy([file("module.py")]);
	expect(() => discoverTestSource(root, p, "existing")).toThrow("MA4_VALIDATION_MISSING");
	expect(discoverTestSource(root, p, "auto").generation).toBe("required");
	p.files.push(file("suite_test.py"), file("README.md", "Run the test suite"));
	file("test_unapproved.py");
	expect(discoverTestSource(root, p, "generated")).toMatchObject({
		targets: ["suite_test.py"],
		documents: ["README.md"],
		generation: "required",
	});
	expect(discoverTestSource(root, p, "auto").generation).toBe("assess-coverage");
});
it.each([
	["pytest.ini", "[pytest]\ntestpaths = specs\npython_files = check_*.py"],
	["setup.cfg", "[tool:pytest]\ntestpaths =\n    specs\npython_files = check_*.py"],
	["pyproject.toml", '[tool.pytest.ini_options]\ntestpaths = ["specs"]\npython_files = [\n "check_*.py",\n]'],
])("honors filename and root rules in %s", async (name, contents) => {
	const config = file(name, contents),
		yes = file("specs/check_a.py"),
		other = file("check_b.py");
	const result = discoverTestSource(root, policy([config, yes, other]), "existing");
	expect(result).toMatchObject({ configFile: name, targets: [yes] });
});
vi.mock("node:child_process", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:child_process")>();
	return {
		...original,
		execFileSync: (bin: string, args: string[], options: object) => {
			if (bin !== "docker") throw Error("unexpected command");
			if (process.env.PI_TEST_PYTEST_IMAGE) return original.execFileSync(bin, args, options);
			expect(args).toContain("--read-only");
			expect(args).toContain("none");
			expect(args).not.toContain("--mount");
			return original.execFileSync("python", args.slice(args.indexOf("-I")), options);
		},
	};
});
it("retains explicitly configured regression targets under generated and auto modes", () => {
	const legacy = file("contract.py");
	const auto = file("test_new.py");
	const policyWithLegacy = policy([legacy, auto], [legacy + "::test_contract"]);
	for (const mode of ["generated", "auto"] as const)
		expect(discoverTestSource(root, policyWithLegacy, mode).targets).toEqual([legacy + "::test_contract", auto]);
});
