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

  it("supports capability lookup", () => {
    expect(isKnownCapabilityId("page.extract")).toBe(true);
    expect(isKnownCapabilityId("page.run-javascript")).toBe(false);
  });
});
