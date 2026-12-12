import { execFileSync } from "node:child_process";
import { assertSandboxContainerOwner, SANDBOX_CONTAINER_OWNER_LABEL } from "./config.ts";
export function removeRunContainers(containerOwner: string): boolean {
	assertSandboxContainerOwner(containerOwner);
	const ownerFilter = "label=" + SANDBOX_CONTAINER_OWNER_LABEL + "=" + containerOwner;
	const list = () =>
		execFileSync("docker", ["ps", "-a", "--no-trunc", "--filter", ownerFilter, "--format", "{{.ID}}"], {
			encoding: "utf8",
			timeout: 10_000,
			windowsHide: true,
		})
			.trim()
			.split(/\s+/u)
			.filter(Boolean);
	for (const id of list()) {
		if (!/^[a-f0-9]{64}$/u.test(id)) throw new Error("EVAL_SANDBOX_CLEANUP_ID_INVALID");
		execFileSync("docker", ["rm", "-f", id], { timeout: 10_000, windowsHide: true, stdio: "ignore" });
	}
	return list().length === 0;
}
