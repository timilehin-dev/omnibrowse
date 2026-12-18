// Barrel for the built-in page and tab tools.
export * from "./types";
export * from "./helpers";
export { PAGE_TOOLS } from "./page";
export { TAB_TOOLS } from "./tabs";

import type { ToolDefinition } from "./types";
import { PAGE_TOOLS } from "./page";
import { TAB_TOOLS } from "./tabs";

export const TOOLS: ToolDefinition[] = [...PAGE_TOOLS, ...TAB_TOOLS];
export const TOOL_BY_NAME = new Map(TOOLS.map((definition) => [definition.name, definition]));
