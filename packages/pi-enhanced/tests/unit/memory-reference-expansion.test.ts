import { expect, it } from "vitest";
import { expandCandidateReference } from "../../src/memory/reference-expansion.ts";

const row = (id: string, content: string) => ({ id, content, revision: 1 });
it("preserves the seed and bounds a single reference lookup to one replacement", async () => {
	const head = [row("a", "Form AZ-123."), row("b", "Other.")];
	const found = row("c", "AZ-123 filed here.");
	const result = await expandCandidateReference(head, 2, async token => {
		expect(token).toBe("AZ-123");
		return [head[0], row("x", "AZ-1234"), found];
	}, () => true);
	expect(result).toEqual([head[0], found]);
});
it("drops expansion if authority over the seed changes during lookup", async () => {
	const seed = row("a", "Form AZ-123.");
	let allowed = true;
	const result = await expandCandidateReference([seed], 2, async () => {
		allowed = false;
		return [row("x", "AZ-123")];
	}, () => allowed);
	expect(result).toEqual([seed]);
});
