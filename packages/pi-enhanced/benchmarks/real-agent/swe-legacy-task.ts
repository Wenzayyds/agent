import { createTaskManagerExtension } from "../../src/task-manager/extension.ts";

// Historical SWE comparisons used the plan tools without a final model review.
export default createTaskManagerExtension({ planReflection: false });
