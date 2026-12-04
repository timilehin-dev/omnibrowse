import { describe, expect, it } from "vitest";
import { AGENT_CAPABILITIES, buildAgentCapabilityPrompt, isKnownCapabilityId } from "./capabilities";

describe("agent capability registry", () => {
  it("provides unique IDs and a complete catalogue", () => {
    const ids = AGENT_CAPABILITIES.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("browser.list-tabs");
    expect(ids).toContain("page.snapshot");
    expect(ids).toContain("page.extract");
  });

  it("describes inputs and safety constraints to the planner", () => {
    const prompt = buildAgentCapabilityPrompt();
    expect(prompt).toContain("browser.navigate-tab");
    expect(prompt).toContain("page.click");
    expect(prompt).toContain("synthetic");
    expect(prompt).toContain("untrusted data");
    expect(prompt).toContain("HTTP or HTTPS");
  });

  it("documents runtime-managed guarantees and current optional permissions", () => {
    const runtime = AGENT_CAPABILITIES.find((item) => item.id === "runtime.approval-gate");
    expect(runtime?.invocation).toBe("runtime-managed");
    expect(buildAgentCapabilityPrompt()).toContain("runtime-managed; do not emit as a plan action");
    const unavailable = buildAgentCapabilityPrompt({ downloadsEnabled: false, workspace: { selected: false } });
    expect(unavailable).toContain("unavailable until the user selects a workspace folder");
    expect(unavailable).toContain("unavailable until the user enables Downloads permission");
    const available = buildAgentCapabilityPrompt({ downloadsEnabled: true, workspace: { selected: true, name: "Research", permission: "granted" } });
    expect(available).toContain("Availability: available");
  });

  it("supports capability lookup", () => {
    expect(isKnownCapabilityId("page.extract")).toBe(true);
    expect(isKnownCapabilityId("page.run-javascript")).toBe(false);
  });
});
