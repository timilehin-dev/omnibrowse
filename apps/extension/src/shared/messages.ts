export type InteractiveElement = {
  index: number;
  tag: string;
  role: string | null;
  label: string;
  disabled: boolean;
};

export type PageSnapshot = {
  url: string;
  title: string;
  text: string;
  interactiveElements: InteractiveElement[];
};

export type TabSummary = {
  id: number;
  title: string;
  url: string;
  active: boolean;
  windowId: number;
  favIconUrl?: string;
};

export type PageAction =
  | { kind: "click"; elementIndex: number }
  | { kind: "type"; elementIndex: number; value: string; clearFirst?: boolean }
  | { kind: "select"; elementIndex: number; value: string }
  | { kind: "scroll"; direction: "up" | "down"; amount?: number; elementIndex?: number };

export type BrowserRequest =
  | { type: "BROWSER_GET_TABS" }
  | { type: "BROWSER_GET_ACTIVE_TAB" }
  | { type: "BROWSER_CREATE_TAB"; url?: string; active?: boolean }
  | { type: "BROWSER_NAVIGATE"; tabId?: number; url: string }
  | { type: "BROWSER_RELOAD_TAB"; tabId: number }
  | { type: "BROWSER_GO_BACK"; tabId: number }
  | { type: "BROWSER_GO_FORWARD"; tabId: number }
  | { type: "BROWSER_ACTIVATE_TAB"; tabId: number }
  | { type: "BROWSER_CLOSE_TAB"; tabId: number }
  | { type: "BROWSER_GET_SNAPSHOT"; tabId: number }
  | { type: "BROWSER_EXECUTE_PAGE_ACTION"; tabId: number; action: PageAction };

export type ContentRequest =
  | { type: "CONTENT_GET_SNAPSHOT" }
  | { type: "CONTENT_EXECUTE_ACTION"; action: PageAction };

export type BrowserResponse =
  | { ok: true; data: TabSummary[] | TabSummary | PageSnapshot | { executed: true } }
  | { ok: false; error: string };

export type ContentResponse =
  | { ok: true; snapshot: PageSnapshot }
  | { ok: true; executed: true }
  | { ok: false; error: string };
