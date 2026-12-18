// Barrel for the schedule tools.

import type { ToolDefinition } from "../../defs";
import { SCHEDULE_CREATE_TOOLS } from "./create";
import { SCHEDULE_MANAGE_TOOLS } from "./manage";

export const TOOLS: ToolDefinition[] = [
  ...SCHEDULE_CREATE_TOOLS,
  ...SCHEDULE_MANAGE_TOOLS
];
