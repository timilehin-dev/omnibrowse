import { describe, expect, it } from "vitest";
import { normalizeWorkspacePath } from "./workspace-path";

describe("workspace path boundary", () => {
  it("normalizes relative paths", () => {
    expect(normalizeWorkspacePath("reports\\2026\\summary.txt")).toBe("reports/2026/summary.txt");
    expect(normalizeWorkspacePath("", true)).toBe("");
  });
  it("rejects traversal and absolute paths", () => {
    for (const path of ["../secret.txt", "reports/../../secret", "/etc/passwd", "C:\\secret.txt", "reports//file.txt", "./file.txt"]) {
      expect(() => normalizeWorkspacePath(path)).toThrow();
    }
  });
});
