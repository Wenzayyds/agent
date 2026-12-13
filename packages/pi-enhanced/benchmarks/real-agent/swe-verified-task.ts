import { createTaskManagerExtension } from "../../src/task-manager/extension.ts";

// Verified OFF and V2 must receive the same initial system prompt.
export default createTaskManagerExtension({ planReflection: "review-only" });
