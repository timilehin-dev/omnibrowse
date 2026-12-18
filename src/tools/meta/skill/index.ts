// Barrel for the skill tools.

import type { ToolDefinition } from "../../defs";
import { SKILL_SAVE_TOOLS } from "./save";
import { SKILL_RUN_TOOLS } from "./run";
import { SKILL_LIFE_TOOLS } from "./learn";

export const TOOLS: ToolDefinition[] = [
  ...SKILL_SAVE_TOOLS,
  ...SKILL_RUN_TOOLS,
  ...SKILL_LIFE_TOOLS
];
