// Barrel for the detached task tools.

import type { ToolDefinition } from "../../defs";
import { TASK_TOOLS } from "./tasks";
import { TASK_WAIT_TOOLS } from "./wait";

export const TOOLS: ToolDefinition[] = [
  ...TASK_TOOLS,
  ...TASK_WAIT_TOOLS
];
