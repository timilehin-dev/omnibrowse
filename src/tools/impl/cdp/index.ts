// Barrel for the CDP power tier.

import type { ToolDefinition } from "../../defs";
import { CDP_INPUT_TOOLS } from "./input";
import { CDP_CAPTURE_TOOLS } from "./capture";
import { CDP_NET_TOOLS } from "./net";

export const TOOLS: ToolDefinition[] = [
  ...CDP_INPUT_TOOLS,
  ...CDP_CAPTURE_TOOLS,
  ...CDP_NET_TOOLS
];
