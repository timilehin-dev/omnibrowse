// Shared constants for the CDP routes.

export const BUTTONS: Record<string, { cdp: "left" | "right" | "middle"; mask: number }> = {
  left: { cdp: "left", mask: 1 },
  right: { cdp: "right", mask: 2 },
  middle: { cdp: "middle", mask: 4 }
};

export type KeySpec = { key: string; code: string; keyCode: number; text?: string };

export const NAMED_KEYS: Record<string, KeySpec> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  del: { key: "Delete", code: "Delete", keyCode: 46 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " }
};

for (let n = 1; n <= 12; n += 1) {
  NAMED_KEYS[`f${n}`] = { key: `F${n}`, code: `F${n}`, keyCode: 111 + n };
}

export function resolveKey(raw: string): KeySpec {
  const trimmed = raw.trim();
  const named = NAMED_KEYS[trimmed.toLowerCase()];
  if (named) return named;

  if (Array.from(trimmed).length === 1) {
    const isLetter = /^[a-z]$/i.test(trimmed);
    const isDigit = /^[0-9]$/.test(trimmed);
    const upper = trimmed.toUpperCase();
    return {
      key: trimmed,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${trimmed}` : "",
      keyCode: isLetter || isDigit ? upper.charCodeAt(0) : 0,
      text: trimmed
    };
  }

  throw new Error(
    `Unsupported key "${raw}". Use a single character or one of: Enter, Tab, Escape, Backspace, Delete, Insert, Home, End, PageUp, PageDown, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Space, F1-F12.`
  );
}

export function modifierMask(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value) & 15;
  const names = Array.isArray(value) ? value.map(String) : typeof value === "string" ? value.split(/[+,|\s]+/) : [];
  let mask = 0;
  for (const raw of names) {
    const name = raw.trim().toLowerCase();
    if (name === "alt" || name === "option") mask |= 1;
    else if (name === "ctrl" || name === "control") mask |= 2;
    else if (name === "meta" || name === "cmd" || name === "command" || name === "win") mask |= 4;
    else if (name === "shift") mask |= 8;
  }
  return mask;
}

export type AxNode = {
  nodeId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  parentId?: string;
};

export type NetRow = {
  requestId: string;
  url: string;
  method: string;
  type: string;
  status: number;
  mime: string;
  fromCache: boolean;
};
