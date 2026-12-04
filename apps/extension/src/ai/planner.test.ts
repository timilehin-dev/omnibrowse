import { describe, expect, it, vi } from "vitest";
import type { PageSnapshot } from "../shared/messages";
import { draftWorkflow } from "./planner";
import type { ChatCompletionClient, ChatMessage } from "./openai-compatible";

const snapshot: PageSnapshot = {
  url: "https://example.com/careers?session=private#jobs",
  title: "Careers",
  text: "Page body is deliberately not sent.",
  capturedAt: "2026-12-04T10:00:00.000Z",
  interactiveElements: [{
    ref: "ob-1",
    index: 0,
    tag: "a",
    role: "link",
    label: "Open jobs",
    text: "Open jobs",
    href: "https://example.com/jobs",
    visible: true,
    enabled: true
  }]
};

function clientReturning(content: string): ChatCompletionClient & { complete: ReturnType<typeof vi.fn> } {
  return { complete: vi.fn(async (_messages: ChatMessage[]) => content) };
}

describe("natural-language workflow planner", () => {
  it("creates a validated draft from structured model output", async () => {
    const client = clientReturning(JSON.stringify({
      name: "Open jobs",
      steps: [
        { id: "open-jobs", label: "Open the jobs link", action: { kind: "click", elementRef: "ob-1" } },
        { id: "read-title", action: { kind: "extract", field: "page-title" }, saveAs: "pageTitle" }
      ]
    }));
    const draft = await draftWorkflow("Open the jobs page and read its title", snapshot, client);
    expect(draft.name).toBe("Open jobs");
    expect(draft.steps).toHaveLength(2);
    expect(draft.steps[0]?.action).toEqual({ kind: "click", elementRef: "ob-1" });
    const sent = JSON.stringify(client.complete.mock.calls[0]);
    expect(sent).not.toContain("session=private");
    expect(sent).not.toContain("Page body is deliberately not sent.");
    expect(sent).toContain("ob-1");
  });

  it("normalizes direct action-shaped steps and supplies an extraction variable", async () => {
    const client = clientReturning(JSON.stringify({
      name: "Read page information",
      steps: [
        { id: "read-title", kind: "extract", field: "page-title" },
        { id: "open-link", kind: "click", elementRef: "ob-1" }
      ]
    }));
    const draft = await draftWorkflow("Read the page title and open the jobs link", snapshot, client);
    expect(draft.steps[0]?.action).toEqual({ kind: "extract", field: "page-title" });
    expect(draft.steps[0]?.saveAs).toBe("extracted1");
    expect(draft.steps[1]?.action).toEqual({ kind: "click", elementRef: "ob-1" });
  });

  it("repairs one malformed planner response and validates the corrected plan", async () => {
    const corrected = JSON.stringify({
      name: "Read title",
      steps: [{ id: "read-title", action: { kind: "extract", field: "page-title" }, saveAs: "title" }],
      browserActions: []
    });
    const client = {
      complete: vi.fn()
        .mockResolvedValueOnce(JSON.stringify({ name: "Broken", steps: [{ id: "ai-step-1" }] }))
        .mockResolvedValueOnce(corrected)
    } as unknown as ChatCompletionClient & { complete: ReturnType<typeof vi.fn> };
    const draft = await draftWorkflow("Read the page title", snapshot, client);
    expect(draft.steps).toHaveLength(1);
    expect(draft.steps[0]?.action).toEqual({ kind: "extract", field: "page-title" });
    expect(client.complete).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(client.complete.mock.calls[1])).toContain("Previous invalid response");
  });

  it("does not make repeated repair attempts when the repaired plan is still invalid", async () => {
    const client = {
      complete: vi.fn()
        .mockResolvedValueOnce(JSON.stringify({ name: "Broken", steps: [{ id: "bad" }] }))
        .mockResolvedValueOnce(JSON.stringify({ name: "Still broken", steps: [{ id: "bad" }] }))
    } as unknown as ChatCompletionClient & { complete: ReturnType<typeof vi.fn> };
    await expect(draftWorkflow("Do something", snapshot, client)).rejects.toThrow("after one repair attempt");
    expect(client.complete).toHaveBeenCalledTimes(2);
  });

  it("rejects invented element references", async () => {
    const client = clientReturning(JSON.stringify({
      name: "Unsafe draft",
      steps: [{ id: "click", action: { kind: "click", elementRef: "ob-999" } }]
    }));
    await expect(draftWorkflow("Click a button", snapshot, client)).rejects.toThrow("unknown element reference");
  });

  it("rejects malformed JSON and invalid workflow actions", async () => {
    await expect(draftWorkflow("Do a task", snapshot, clientReturning("not json"))).rejects.toThrow("valid JSON");
    const client = clientReturning(JSON.stringify({
      name: "Bad action",
      steps: [{ id: "bad", action: { kind: "run-javascript", code: "alert(1)" } }]
    }));
    await expect(draftWorkflow("Run a script", snapshot, client)).rejects.toThrow("valid action");
  });

  it("rejects empty and oversized user instructions", async () => {
    const client = clientReturning("{}");
    await expect(draftWorkflow(" ", snapshot, client)).rejects.toThrow("Describe the browser task");
    await expect(draftWorkflow("x".repeat(4001), snapshot, client)).rejects.toThrow("under 4000");
    expect(client.complete).not.toHaveBeenCalled();
  });

  it("treats model output as a draft and does not execute browser actions", async () => {
    const client = clientReturning(JSON.stringify({
      name: "Draft only",
      steps: [{ id: "extract", action: { kind: "extract", field: "page-title" }, saveAs: "title" }]
    }));
    const draft = await draftWorkflow("Read the title", snapshot, client);
    expect(draft.steps[0]?.action.kind).toBe("extract");
  });

  it("returns a conversational answer without browser actions in chat mode", async () => {
    const client = clientReturning(JSON.stringify({
      name: "Explain a concept",
      response: "Opportunity cost is the value of the next best alternative forgone.",
      steps: []
    }));
    const result = await draftWorkflow("What is opportunity cost?", snapshot, client, undefined, [], true);
    expect(result.steps).toHaveLength(0);
    expect(result.response).toContain("next best alternative");
  });

  it("includes recent user and assistant turns when planning a chat task", async () => {
    const client = clientReturning(JSON.stringify({
      name: "Read the jobs link",
      response: "I will open the jobs link.",
      steps: [{ id: "open", action: { kind: "click", elementRef: "ob-1" } }]
    }));
    await draftWorkflow("Now open it", snapshot, client, undefined, [
      { role: "user", content: "Find the careers page." },
      { role: "assistant", content: "I found the careers page." }
    ], true);
    const sent = JSON.stringify(client.complete.mock.calls[0]);
    expect(sent).toContain("Find the careers page");
    expect(sent).toContain("I found the careers page");
  });

  it("plans browser tab operations only for known tabs", async () => {
    const tabs = [{ id: 41, title: "Research", url: "https://example.com", active: true, windowId: 1 }];
    const client = clientReturning(JSON.stringify({
      name: "Open a new research tab",
      response: "I will open the requested site.",
      steps: [],
      browserActions: [
        { kind: "create-tab", url: "https://example.org", active: true },
        { kind: "activate-tab", tabId: 41 }
      ]
    }));
    const result = await draftWorkflow("Open another site", snapshot, client, undefined, [], true, tabs);
    expect(result.steps).toHaveLength(0);
    expect(result.browserActions).toEqual([
      { kind: "create-tab", url: "https://example.org/", active: true },
      { kind: "activate-tab", tabId: 41 }
    ]);
    expect(JSON.stringify(client.complete.mock.calls[0])).toContain("browserTabs");
  });

  it("allows explicit close-tab actions only for known tabs", async () => {
    const tabs = [{ id: 41, title: "Research", url: "https://example.com", active: true, windowId: 1 }];
    const client = clientReturning(JSON.stringify({ name: "Close research tab", steps: [], browserActions: [{ kind: "close-tab", tabId: 41 }] }));
    const result = await draftWorkflow("Close the research tab", snapshot, client, undefined, [], true, tabs);
    expect(result.browserActions).toEqual([{ kind: "close-tab", tabId: 41 }]);
  });
  it("validates browser download capabilities and safe filenames", async () => {
    const network = clientReturning(JSON.stringify({ name: "Inspect requests", steps: [], browserActions: [{ kind: "inspect-network", durationMs: 4000 }] }));
    const networkResult = await draftWorkflow("Inspect network requests", snapshot, network, undefined, [], true, []);
    expect(networkResult.browserActions).toEqual([{ kind: "inspect-network", durationMs: 4000 }]);
    const screenshot = clientReturning(JSON.stringify({ name: "Inspect visual layout", steps: [], browserActions: [{ kind: "capture-screenshot" }] }));
    const visual = await draftWorkflow("Inspect the visual layout", snapshot, screenshot, undefined, [], true, []);
    expect(visual.browserActions).toEqual([{ kind: "capture-screenshot" }]);
    const listing = clientReturning(JSON.stringify({ name: "List downloads", steps: [], browserActions: [{ kind: "list-downloads" }] }));
    const listed = await draftWorkflow("List recent downloads", snapshot, listing, undefined, [], true, []);
    expect(listed.browserActions).toEqual([{ kind: "list-downloads" }]);
    const download = clientReturning(JSON.stringify({ name: "Download report", steps: [], browserActions: [{ kind: "download-file", url: "https://example.com/report.pdf", filename: "report.pdf" }] }));
    const result = await draftWorkflow("Download the report", snapshot, download, undefined, [], true, []);
    expect(result.browserActions).toEqual([{ kind: "download-file", url: "https://example.com/report.pdf", filename: "report.pdf" }]);
    const unsafe = clientReturning(JSON.stringify({ name: "Unsafe filename", steps: [], browserActions: [{ kind: "download-file", url: "https://example.com/report.pdf", filename: "../secret.txt" }] }));
    await expect(draftWorkflow("Download the file", snapshot, unsafe, undefined, [], true, [])).rejects.toThrow("simple filename");
  });

  it("rejects close-tab plans without explicit non-negated user intent", async () => {
    const tabs = [{ id: 41, title: "Research", url: "https://example.com", active: true, windowId: 1 }];
    const implicit = clientReturning(JSON.stringify({ name: "Inspect tabs", steps: [], browserActions: [{ kind: "close-tab", tabId: 41 }] }));
    await expect(draftWorkflow("List my open tabs", snapshot, implicit, undefined, [], true, tabs)).rejects.toThrow("explicit");
    const negated = clientReturning(JSON.stringify({ name: "Keep tabs open", steps: [], browserActions: [{ kind: "close-tab", tabId: 41 }] }));
    await expect(draftWorkflow("Do not close tabs", snapshot, negated, undefined, [], true, tabs)).rejects.toThrow("explicit");
  });
  it("rejects browser operations targeting unknown tabs and unsafe URLs", async () => {
    const unknownTab = clientReturning(JSON.stringify({
      name: "Switch tabs",
      steps: [],
      browserActions: [{ kind: "activate-tab", tabId: 999 }]
    }));
    await expect(draftWorkflow("Switch tabs", snapshot, unknownTab, undefined, [], true, [])).rejects.toThrow("not in the current browser tab list");

    const unsafeUrl = clientReturning(JSON.stringify({
      name: "Open internal page",
      steps: [],
      browserActions: [{ kind: "create-tab", url: "javascript:alert(1)" }]
    }));
    await expect(draftWorkflow("Open a page", snapshot, unsafeUrl, undefined, [], true, [])).rejects.toThrow();
  });
});
