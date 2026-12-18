// Barrel for the browser-API breadth tools.
export * from "./helpers";
export { COOKIE_TOOLS } from "./cookies";
export { HISTORY_TOOLS } from "./history";
export { READING_TOOLS } from "./reading";
export { DOWNLOAD_TOOLS } from "./downloads";
export { DATA_TOOLS } from "./data";
export { STORAGE_TOOLS } from "./storage";
export { CAPTURE_TOOLS } from "./capture";

import type { ToolDefinition } from "../../defs";
import { COOKIE_TOOLS } from "./cookies";
import { HISTORY_TOOLS } from "./history";
import { READING_TOOLS } from "./reading";
import { DOWNLOAD_TOOLS } from "./downloads";
import { DATA_TOOLS } from "./data";
import { STORAGE_TOOLS } from "./storage";
import { CAPTURE_TOOLS } from "./capture";

export const TOOLS: ToolDefinition[] = [
  ...COOKIE_TOOLS,
  ...HISTORY_TOOLS,
  ...DOWNLOAD_TOOLS,
  ...DATA_TOOLS,
  ...READING_TOOLS,
  ...STORAGE_TOOLS,
  ...CAPTURE_TOOLS
];
