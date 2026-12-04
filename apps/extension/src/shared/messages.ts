export type PageSnapshot = {
  url: string;
  title: string;
  text: string;
  interactiveElements: Array<{
    index: number;
    tag: string;
    role: string | null;
    label: string;
    disabled: boolean;
  }>;
};

export type ExtensionMessage =
  | { type: "PAGE_GET_SNAPSHOT" }
  | { type: "PAGE_GET_STATUS" };

export type ExtensionMessageResponse =
  | { ok: true; snapshot: PageSnapshot }
  | { ok: true; status: { ready: boolean; tabId?: number } }
  | { ok: false; error: string };
