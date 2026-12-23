import type { DataSettings, PowerSettings, Settings } from "../shared/types";

type PowerKey = Exclude<keyof PowerSettings, "enabled">;
type DataKey = keyof DataSettings;

type Rule<T extends string> = { key: T; label: string };

const POWER_TOOLS: Record<string, Rule<PowerKey>> = {
  page_trusted_click: { key: "trustedInput", label: "Trusted input" },
  page_eval: { key: "evaluate", label: "Page evaluation" },
  page_upload: { key: "upload", label: "File upload" },
  page_fullshot: { key: "fullshot", label: "Full-page screenshots" },
  page_pdf: { key: "pdf", label: "PDF export" },
  page_ax: { key: "accessibility", label: "Accessibility tree" },
  net_inspect: { key: "networkBodies", label: "Network response bodies" },
  emulate: { key: "emulation", label: "Device emulation" },
  emulate_reset: { key: "emulation", label: "Device emulation" }
};

const DATA_TOOLS: Record<string, Rule<DataKey>> = {
  storage_get: { key: "storage", label: "Site storage" },
  storage_set: { key: "storage", label: "Site storage" },
  storage_clear: { key: "storage", label: "Site storage" },
  site_clear: { key: "storage", label: "Site storage" },
  cookie_get: { key: "cookies", label: "Cookies" },
  cookie_set: { key: "cookies", label: "Cookies" },
  cookie_clear: { key: "cookies", label: "Cookies" },
  history_search: { key: "history", label: "History" },
  history_delete: { key: "history", label: "History" },
  bookmark_list: { key: "bookmarks", label: "Bookmarks" },
  bookmark_add: { key: "bookmarks", label: "Bookmarks" },
  bookmark_remove: { key: "bookmarks", label: "Bookmarks" },
  reading_list: { key: "bookmarks", label: "Reading list" },
  download_list: { key: "downloads", label: "Downloads" },
  download_start: { key: "downloads", label: "Downloads" },
  download_cancel: { key: "downloads", label: "Downloads" },
  clipboard_write: { key: "clipboard", label: "Clipboard" },
  page_mhtml: { key: "capture", label: "Page capture" }
};

/**
 * Refuse a capability the user has not enabled. This is the single runtime
 * gate shared by the agent loop, the sandbox and every tool caller; the
 * manifest only decides what Chrome grants, not what this profile may use.
 */
export function capabilityRefusal(target: string, settings: Settings): string | null {
  const powerRule = POWER_TOOLS[target];
  if (powerRule) {
    const power = settings.capabilities?.power;
    if (!power?.enabled) {
      return "Power mode is off. Enable it in Settings → Capabilities; Chrome will ask for the debugger permission.";
    }
    if (power[powerRule.key] !== true) {
      return `${powerRule.label} is disabled in Settings → Capabilities. Enable that capability and retry.`;
    }
  }

  const dataRule = DATA_TOOLS[target];
  if (dataRule && settings.capabilities?.data?.[dataRule.key] === false) {
    return `${dataRule.label} access is disabled in Settings → Capabilities. Enable it and retry.`;
  }

  return null;
}

/** Tool targets governed by the optional debugger permission. */
export const POWER_TOOL_TARGETS = Object.freeze(Object.keys(POWER_TOOLS));

/** Tool targets governed by a data capability toggle. */
export const DATA_TOOL_TARGETS = Object.freeze(Object.keys(DATA_TOOLS));
