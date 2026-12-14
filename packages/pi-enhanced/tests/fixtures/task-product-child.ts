import { runProductTask } from "../../src/task-manager/product.ts";

import { TaskService } from "../../src/task-manager/service.ts";

// Fault injection after SQLite commit, before the process updates its in-memory binding.
if (process.argv[3] === "switch") {
	const bind = TaskService.prototype.bindPlan;
	TaskService.prototype.bindPlan = function (snapshot, session, leaf) {
		if (snapshot.task.planRevision === 3) process.exit(79);
		bind.call(this, snapshot, session, leaf);
	};
}
// Stop without disposing the session or gateway. Only the parent process can resume the run.
let frozen = 0;
await runProductTask({
	...JSON.parse(process.argv[2]!),
	onProgress(message: string) {
		if (process.argv[3] === "preparation" && message.includes("MA4_GENERATED_SOURCE_REJECTED")) process.exit(79);
		if (message.includes("pi_task_") && ++frozen === Number(process.argv[3] ?? 1)) process.exit(79);
	},
});
