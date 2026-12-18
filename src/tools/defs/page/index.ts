// Barrel for the page tool definitions.

import type { ToolDefinition } from "../types";
import { PAGE_READ_TOOLS } from "./read";
import { PAGE_ACT_TOOLS } from "./act";
import { PAGE_CAPTURE_TOOLS } from "./capture";

export const PAGE_TOOLS: ToolDefinition[] = [
  ...PAGE_READ_TOOLS,
  ...PAGE_ACT_TOOLS,
  ...PAGE_CAPTURE_TOOLS
];
