import { randomUUID } from "node:crypto";
import type { MultiLocalOptions, runMultiLocal } from "../../src/multi-local/coordinator.ts";
import type { MultiLocalRequest } from "../../src/multi-local/protocol.ts";

const [json, input, checkpoint, producer] = process.argv.slice(2);
const identity = { launchId: randomUUID(), pid: process.pid };
if (json === "a2a-server") {
	const { startA2ATestServer } = await import("../../src/multi-a2a/server.ts");
	const server = await startA2ATestServer(JSON.parse(input!));
	process.send?.({ origin: server.origin, ...identity });
	process.once("message", async () => {
		await server.close();
		process.disconnect?.();
	});
	process.once("disconnect", () => { void server.close(); });
} else {
	const options = JSON.parse(json!) as MultiLocalOptions;
	const request = JSON.parse(input!) as MultiLocalRequest | { resume: string };
	try {
		const run: typeof runMultiLocal = (producer ? await import(producer) : await import("../../src/multi-local/coordinator.ts")).runMultiLocal;
		const result = await run({
			...options,
			onCheckpoint: (name, taskId) => {
				if (checkpoint === name) {
					process.send?.({ checkpoint: name, taskId, ...identity }, () => process.exit(79));
					process.exit(79);
				}
			},
		}, request);
		process.send?.({ result, ...identity });
	} catch (error) {
		process.send?.({ error: error instanceof Error ? error.message : "unknown", ...identity });
	} finally {
		process.disconnect?.();
	}
}
