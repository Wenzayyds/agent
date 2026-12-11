import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClientFactory, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import { describe, expect, it } from "vitest";
import {
	messageFor,
	artifactFromTask,
	type RemoteTestArtifact,
} from "../../src/multi-a2a/contract.ts";
import {
	runMultiLocal,
	type MultiLocalOptions,
} from "../../src/multi-local/coordinator.ts";
import { ENHANCED_CONFIG_FILE } from "../../src/shared/config.ts";
import {
	close,
	dockerImageAvailable,
	sandboxConfigForTesting,
	startStubProvider,
	textSse,
	toolCallSse,
} from "../fixtures/runner-support.ts";

const image =
	process.env.PI_TEST_PYTEST_IMAGE ??
	"sha256:309133b814f07b1ec715984cdaf5c35f26cf1e0500bc85732442b69af5ca753f";
const auth = {
	principalId: "ma6-independent",
	token: "ma6_dummy_loopback_fixture_token_only_021",
};
const filename = "rates.py";
const draft = {
	kind: "draft",
	draft: {
		criteria: [{ id: "double", text: "Twice the input is returned." }],
		cases: [
			{
				id: "positive",
				criterionId: "double",
				module: "rates",
				call: "double",
				args: [3],
				expected: 6,
			},
		],
	},
};

describe.skipIf(!dockerImageAvailable() || !dockerImageAvailable(image))(
	"generated pytest over authenticated A2A",
	() => {
		it.each(["normal", "altered artifact", "stale source"] as const)(
			"checks a remote frozen suite before completion (%s)",
			async (scenario) => {
				const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ma6-"));
				const agentDir = join(root, "agent"),
					workspace = join(root, "work");
				mkdirSync(agentDir);
				mkdirSync(workspace);
				writeFileSync(
					join(workspace, filename),
					"def double(value):\n    return value\n",
				);
				writeFileSync(
					join(agentDir, ENHANCED_CONFIG_FILE),
					JSON.stringify({ budget: { tier: "premium", maxRequests: 8 } }),
				);
				const wire: Record<string, unknown>[] = [];
				const stub = await startStubProvider((body, res) => {
					wire.push(body);
					const generation = JSON.stringify(
						(body.messages as unknown[])[0],
					).includes("preparing a pytest suite");
					const sse = generation
						? textSse(JSON.stringify(draft), 45, 15)
						: wire.length === 2
							? toolCallSse(
									"edit",
									{
										path: filename,
										edits: [
											{ oldText: "return value", newText: "return value * 2" },
										],
									},
									46,
									8,
								)
							: textSse("Edited.", 47, 3);
					res
						.writeHead(200, { "Content-Type": "text/event-stream" })
						.end(
							sse.replaceAll(
								'"model":"deepseek-flash"',
								'"model":' + JSON.stringify(body.model),
							),
						);
				});
				const options: MultiLocalOptions = {
					agentDir,
					sandbox: sandboxConfigForTesting({
						workspace,
						runId: "ma6-" + randomUUID(),
						containerOwner: randomUUID(),
					}),
					pytest: { image, files: [filename], tests: [] },
					provider: {
						baseUrl: stub.url,
						apiKey: "mock-upstream-key",
						modelId: "deepseek-flash",
						pricing: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2 },
					},
				};
				const server = fork(
					fileURLToPath(
						new URL("../fixtures/multi-local-child.ts", import.meta.url),
					),
					[
						"a2a-server",
						JSON.stringify({
							port: 0,
							...auth,
							agentDir,
							sandbox: options.sandbox,
							pytest: options.pytest,
						}),
					],
					{
						execArgv: ["--experimental-strip-types"],
						stdio: ["ignore", "ignore", "inherit", "ipc"],
					},
				);
				const exited = once(server, "exit");
				try {
					const [ready] = await Promise.race([
						once(server, "message"),
						exited.then(() => {
							throw Error("remote worker exited before startup");
						}),
					]);
					const origin = (ready as { origin: string }).origin;
					let changed = false;
					const a2aFetch: typeof fetch = async (input, init) => {
						const response = await fetch(input, init);
						if (changed || scenario === "normal" || !response.ok)
							return response;
						const raw = await response.clone().text();
						const manifest = /"manifestHash"\s*:\s*"[a-f0-9]{64}"/u;
						if (!manifest.test(raw) || !raw.includes("docker-pytest"))
							return response;
						changed = true;
						if (scenario === "stale source") {
							writeFileSync(
								join(workspace, filename),
								"def double(value):\n    return value - 3\n",
							);
							return response;
						}
						return new Response(
							raw.replace(manifest, '"manifestHash":"' + "0".repeat(64) + '"'),
							{
								status: response.status,
								headers: { "content-type": "application/json" },
							},
						);
					};
					const result = await runMultiLocal(
						{ ...options, remoteTest: { origin, ...auth }, a2aFetch },
						{
							goal: "Fix double(value) so it returns two times its input.",
							editFiles: [filename],
							testSource: "generated",
							intent: "bug",
							diagnose: false,
						},
					);
					if (scenario !== "normal") {
						expect(changed).toBe(true);
						expect(result.task.task.status).not.toBe("completed");
						expect(result.state.reason).toBe(
							scenario === "stale source"
								? "MA1_RECEIPT_INVALID"
								: "MA2_ARTIFACT_MISMATCH",
						);
						return;
					}
					expect(result.state.reason, JSON.stringify(result)).toBeUndefined();
					expect(result.task.task.status).toBe("completed");
					expect(result.budget?.requestsCompleted).toBe(3);
					const sdk = await new ClientFactory({
						transports: [
							new JsonRpcTransportFactory({
								fetchImpl: (input, init) => {
									const headers = new Headers(init?.headers);
									headers.set("authorization", "Bearer " + auth.token);
									return fetch(input, { ...init, headers });
								},
							}),
						],
					}).createFromUrl(origin);
					const remote = await sdk.getTask({
						tenant: "",
						id: result.state.report!.remoteA2ATaskId!,
					});
					const content = remote.artifacts[0]?.parts[0]?.content;
					if (content?.$case !== "data")
						throw Error("missing structured remote artifact");
					const artifact = content.value as RemoteTestArtifact;
					expect(artifact.report.receipt.status).toBe("passed");
					expect(artifact.intent.parentTaskId).toBe(result.task.task.taskId);
					expect(artifact.suiteArtifact).toMatchObject({
						suiteId: expect.any(String),
						manifestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
						version: 1,
					});
					expect(JSON.stringify(artifact.suiteArtifact?.inline)).toContain(
						"test_positive",
					);
					expect(artifact.intent.suiteId).toBe(artifact.suiteArtifact!.suiteId);
					const duplicate = await sdk.sendMessage(messageFor(artifact.intent));
					expect(duplicate).toMatchObject({
						id: remote.id,
						artifacts: remote.artifacts,
					});
					const altered = structuredClone(remote);
					const part = altered.artifacts[0]!.parts[0]!.content;
					if (part?.$case !== "data") throw Error("missing structured clone");
					(part.value as RemoteTestArtifact).suiteArtifact!.manifestHash =
						"0".repeat(64);
					expect(() => artifactFromTask(altered, artifact)).toThrow();
					await expect(
						sdk.sendMessage(
							messageFor({ ...artifact.intent, suiteId: "0".repeat(64) }),
						),
					).rejects.toThrow();
					expect(wire).toHaveLength(3);
				} finally {
					if (server.exitCode === null && server.signalCode === null)
						server.send("shutdown");
					await exited;
					await close(stub.server);
					rmSync(root, {
						recursive: true,
						force: true,
						maxRetries: 4,
						retryDelay: 100,
					});
				}
			},
			90_000,
		);
	},
);
