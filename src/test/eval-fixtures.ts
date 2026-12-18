// Named, offline browser-task fixtures for the eval harness.
//
// Each fixture scripts the model turns and the fake page/RPC surface, so the
// scoreboard runs deterministically with no provider, network or Chrome. The
// harness consumes these through `runFixture`; the report never serialises the
// fixture itself, only its metrics.

import type { RunSource, RunStatus, Settings, SnapshotNode } from "../shared/types";

export type FixtureCall = {
  name: string;
  args?: Record<string, unknown>;
};

export type Turn = {
  text?: string;
  calls?: FixtureCall[];
  finish?: "stop" | "tool_calls" | "length";
};

/**
 * The fake page the content bridge would normally describe. `ops` overrides a
 * single `page.op` result body; a function receives the op payload and the full
 * RPC params. `rpc` overrides a whole RPC method (and wins over `ops`).
 */
export type PageFixture = {
  title?: string;
  url?: string;
  text?: string;
  snapshot?: SnapshotNode[];
  total?: number;
  truncated?: boolean;
  find?: Record<string, SnapshotNode[]>;
  screenshot?: string;
  ops?: Record<string, unknown | ((payload: Record<string, unknown> | undefined, params: Record<string, unknown>) => unknown)>;
};

export type EvalFixture = {
  name: string;
  tags: string[];
  goal: string;
  turns: Turn[];
  expectedStatus: RunStatus;
  settings?: Partial<Settings>;
  page?: PageFixture;
  /** Whole-RPC overrides: method -> value or `(params) => value`. */
  rpc?: Record<string, unknown>;
  expectedTools?: string[];
  maxSteps?: number;
  approve?: boolean;
  source?: RunSource;
  driftVerdicts?: string[];
};

function node(
  ref: string,
  role: string,
  name: string,
  depth = 0,
  extra: Partial<SnapshotNode> = {}
): SnapshotNode {
  return { ref, role, name, depth, flags: [], ...extra };
}

const EXAMPLE_NODES: SnapshotNode[] = [
  node("e1", "heading", "Example Domain"),
  node("e2", "link", "More information...", 0, { interactive: true })
];

const FORM_NODES: SnapshotNode[] = [
  node("e1", "heading", "Shipping estimate"),
  node("e2", "textbox", "Postal code", 0, { interactive: true, value: "" }),
  node("e3", "combobox", "Country", 0, { interactive: true, options: ["Canada", "France", "Japan"] })
];

const DOC_TAB = {
  id: 2,
  windowId: 1,
  title: "Docs",
  url: "https://example.com/docs",
  active: true,
  pinned: false,
  status: "complete",
  audible: false,
  discarded: false,
  index: 1
};

const EXAMPLE_TAB = {
  id: 1,
  windowId: 1,
  title: "Example Domain",
  url: "https://example.com/",
  active: true,
  pinned: false,
  status: "complete",
  audible: false,
  discarded: false,
  index: 0
};

export const EVAL_FIXTURES: EvalFixture[] = [
  {
    name: "snapshot-then-answer",
    tags: ["read", "happy-path"],
    goal: "Read example.com and tell me the headline",
    turns: [
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      { text: "The headline says Example Domain.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["page_snapshot"],
    maxSteps: 2,
    page: { title: "Example Domain", url: "https://example.com/", snapshot: EXAMPLE_NODES }
  },
  {
    name: "text-summary",
    tags: ["read", "text"],
    goal: "Summarise the visible page text",
    turns: [
      { calls: [{ name: "page_text", args: {} }] },
      { text: "The page is the illustrative Example Domain page.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["page_text"],
    maxSteps: 2,
    page: {
      title: "Example Domain",
      url: "https://example.com/",
      text: "Example Domain\nThis domain is for use in illustrative examples."
    }
  },
  {
    name: "parallel-reads",
    tags: ["read", "parallel"],
    goal: "Capture both the interactive and full trees in one step",
    turns: [
      {
        calls: [
          { name: "page_snapshot", args: { mode: "interactive" } },
          { name: "page_snapshot", args: { mode: "full" } }
        ]
      },
      { text: "Both views show the same Example Domain content.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["page_snapshot"],
    maxSteps: 2,
    settings: { parallelToolCalls: true },
    page: { title: "Example Domain", url: "https://example.com/", snapshot: EXAMPLE_NODES }
  },
  {
    name: "find-then-click",
    tags: ["read", "act", "write"],
    goal: "Find the More information link and open it",
    turns: [
      { calls: [{ name: "page_find", args: { query: "More information" } }] },
      { calls: [{ name: "page_click", args: { ref: "e2" } }] },
      { text: "Opened the More information link.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["page_find", "page_click"],
    maxSteps: 3,
    page: {
      title: "Example Domain",
      url: "https://example.com/",
      snapshot: EXAMPLE_NODES,
      find: { "More information": [EXAMPLE_NODES[1]] },
      ops: { click: { clicked: "e2", recovered: false, domChanged: true, effect: "opened documentation", note: "" } }
    }
  },
  {
    name: "find-no-match",
    tags: ["read", "recovery"],
    goal: "Look for a checkout button, then fall back to the full page",
    turns: [
      { calls: [{ name: "page_find", args: { query: "Checkout" } }] },
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      { text: "There is no checkout button on this page.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["page_find", "page_snapshot"],
    maxSteps: 3,
    page: { title: "Example Domain", url: "https://example.com/", snapshot: EXAMPLE_NODES, find: {} }
  },
  {
    name: "navigate-and-read",
    tags: ["navigation", "read"],
    goal: "Open the docs page and read it",
    turns: [
      { calls: [{ name: "navigate", args: { url: "https://example.com/docs" } }] },
      { calls: [{ name: "page_text", args: {} }] },
      { text: "The docs page says Example Domain.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["navigate", "page_text"],
    maxSteps: 3,
    page: {
      title: "Docs",
      url: "https://example.com/docs",
      text: "Docs\nEverything here is an illustrative example.",
      snapshot: EXAMPLE_NODES
    },
    rpc: { "tabs.create": { tab: DOC_TAB } }
  },
  {
    name: "tab-list",
    tags: ["tabs", "read"],
    goal: "List my open tabs",
    turns: [
      { calls: [{ name: "tab_list", args: {} }] },
      { text: "You have the example page and the docs page open.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["tab_list"],
    maxSteps: 2,
    rpc: { "tabs.list": { tabs: [EXAMPLE_TAB, DOC_TAB] } }
  },
  {
    name: "select-option",
    tags: ["act", "write", "form"],
    goal: "Choose Canada in the country selector",
    turns: [
      { calls: [{ name: "page_select", args: { ref: "e3", value: "Canada" } }] },
      { text: "Selected Canada.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["page_select"],
    maxSteps: 2,
    page: {
      title: "Shipping estimate",
      url: "https://example.com/shipping",
      snapshot: FORM_NODES,
      ops: { select: { selected: "Canada", value: "CA", verified: true } }
    }
  },
  {
    name: "approval-denied",
    tags: ["approval", "safety"],
    goal: "Close the current tab",
    turns: [
      { calls: [{ name: "tab_close", args: { tabId: 1 } }] },
      { text: "I will leave the tab open.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["tab_close"],
    maxSteps: 2,
    approve: false,
    page: { title: "Example Domain", url: "https://example.com/", snapshot: EXAMPLE_NODES }
  },
  {
    name: "approval-approved",
    tags: ["approval", "safety"],
    goal: "Close the current tab",
    turns: [
      { calls: [{ name: "tab_close", args: { tabId: 1 } }] },
      { text: "Closed the tab.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["tab_close"],
    maxSteps: 2,
    approve: true,
    settings: { approvalMode: "ask" },
    page: { title: "Example Domain", url: "https://example.com/", snapshot: EXAMPLE_NODES },
    rpc: { "tabs.close": { ok: true } }
  },
  {
    name: "budget-stop",
    tags: ["budget", "guard"],
    goal: "Keep snapshotting until the step budget stops you",
    turns: [
      { calls: [{ name: "page_snapshot", args: {} }] },
      { calls: [{ name: "page_snapshot", args: {} }] }
    ],
    expectedStatus: "budget",
    expectedTools: ["page_snapshot"],
    maxSteps: 1,
    settings: { maxSteps: 1 },
    page: { title: "Example Domain", url: "https://example.com/", snapshot: EXAMPLE_NODES }
  },
  {
    name: "repeat-guard",
    tags: ["guard", "retry"],
    goal: "Repeat the same snapshot until the loop guard notices",
    turns: [
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      { text: "The page has not changed; stopping the retry loop.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["page_snapshot"],
    maxSteps: 4,
    page: { title: "Example Domain", url: "https://example.com/", snapshot: EXAMPLE_NODES }
  },
  {
    name: "tool-error-recovery",
    tags: ["error", "recovery"],
    goal: "Read the page text; if it fails, fall back to a snapshot",
    turns: [
      { calls: [{ name: "page_text", args: {} }] },
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      { text: "The snapshot shows the Example Domain heading.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["page_text", "page_snapshot"],
    maxSteps: 3,
    page: {
      title: "Example Domain",
      url: "https://example.com/",
      snapshot: EXAMPLE_NODES,
      ops: {
        text: () => {
          throw new Error("No readable text in this page");
        }
      }
    }
  },
  {
    name: "text-protocol",
    tags: ["provider", "text-mode"],
    goal: "Read the page using the text tool protocol",
    turns: [
      { text: '```json\n{"tool":"page_snapshot","args":{"mode":"interactive"}}\n```', finish: "stop" },
      { text: "The text protocol read the Example Domain heading.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["page_snapshot"],
    maxSteps: 2,
    settings: { toolMode: "text" },
    page: { title: "Example Domain", url: "https://example.com/", snapshot: EXAMPLE_NODES }
  },
  {
    name: "plan-and-verify",
    tags: ["plan", "evidence"],
    goal: "Plan the check, read the page, then mark the first step done",
    turns: [
      {
        calls: [
          {
            name: "plan",
            args: {
              action: "set",
              goal: "Confirm the example page headline",
              items: [
                { id: "s1", text: "Read the page" },
                { id: "s2", text: "Report the headline" }
              ]
            }
          }
        ]
      },
      { calls: [{ name: "page_snapshot", args: { mode: "interactive" } }] },
      {
        calls: [
          {
            name: "plan",
            args: {
              action: "update",
              ids: ["s1"],
              status: "done",
              evidence: "the snapshot showed the Example Domain heading"
            }
          }
        ]
      },
      { text: "The headline is Example Domain.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["plan", "page_snapshot"],
    maxSteps: 4,
    page: { title: "Example Domain", url: "https://example.com/", snapshot: EXAMPLE_NODES }
  },
  {
    name: "screenshot-no-vision",
    tags: ["capture", "vision"],
    goal: "Take a screenshot without attaching it to the next model call",
    turns: [
      { calls: [{ name: "page_screenshot", args: {} }] },
      { text: "Captured the page image.", finish: "stop" }
    ],
    expectedStatus: "done",
    expectedTools: ["page_screenshot"],
    maxSteps: 2,
    settings: { vision: false },
    page: {
      title: "Example Domain",
      url: "https://example.com/",
      snapshot: EXAMPLE_NODES,
      screenshot: "data:image/png;base64,iVBORw0KGgo="
    }
  }
];

/** Fixture names, for quick uniqueness checks in docs/tests. */
export const FIXTURE_NAMES = EVAL_FIXTURES.map((fixture) => fixture.name);
