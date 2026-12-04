import { describe, expect, it } from "vitest";
import { assessBrowserOperationRisk, assessPageActionRisk } from "./agent-policy";
import type { PageSnapshot } from "../shared/messages";

const snapshot: PageSnapshot = {
  url: "https://example.com", title: "Example", text: "", capturedAt: new Date().toISOString(),
  interactiveElements: [
    { ref: "ob-1", index: 0, tag: "button", role: "button", label: "Delete account", text: "Delete account", visible: true, enabled: true },
    { ref: "ob-2", index: 1, tag: "input", role: "textbox", label: "Email address", text: "", type: "email", visible: true, enabled: true },
    { ref: "ob-3", index: 2, tag: "input", role: "textbox", label: "Password", text: "", type: "password", visible: true, enabled: true },
    { ref: "ob-4", index: 3, tag: "button", role: "button", label: "Search", text: "Search", visible: true, enabled: true }
  ]
};

describe("agent action safety policy", () => {
  it("allows routine read and ordinary interaction without approval", () => {
    expect(assessPageActionRisk({ kind: "extract", field: "page-title" }, snapshot).requiresApproval).toBe(false);
    expect(assessPageActionRisk({ kind: "click", elementRef: "ob-4" }, snapshot).requiresApproval).toBe(false);
    expect(assessPageActionRisk({ kind: "type", elementRef: "ob-2", value: "query" }, snapshot).requiresApproval).toBe(false);
  });

  it("requires approval for destructive controls and credential fields", () => {
    expect(assessPageActionRisk({ kind: "click", elementRef: "ob-1" }, snapshot).risk).toBe("destructive");
    expect(assessPageActionRisk({ kind: "type", elementRef: "ob-3", value: "secret" }, snapshot).requiresApproval).toBe(true);
  });

  it("requires approval for form-submit keyboard actions and tab closure", () => {
    expect(assessPageActionRisk({ kind: "press", key: "Enter", elementRef: "ob-2" }, snapshot).requiresApproval).toBe(true);
    expect(assessBrowserOperationRisk("close-tab").requiresApproval).toBe(true);
    expect(assessBrowserOperationRisk("navigate-tab").requiresApproval).toBe(false);
    expect(assessBrowserOperationRisk("inspect-network").requiresApproval).toBe(true);
    expect(assessBrowserOperationRisk("download-file").requiresApproval).toBe(true);
    expect(assessBrowserOperationRisk("workspace-write").risk).toBe("destructive");
    expect(assessBrowserOperationRisk("workspace-delete").requiresApproval).toBe(true);
  });
});
