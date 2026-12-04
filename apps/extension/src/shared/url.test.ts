import { describe, expect, it } from "vitest";
import { normalizeWebUrl } from "./url";

describe("normalizeWebUrl", () => {
  it("adds HTTPS when the user omits a scheme", () => {
    expect(normalizeWebUrl("example.com")).toBe("https://example.com/");
  });

  it("trims whitespace", () => {
    expect(normalizeWebUrl("  https://example.com/path  ")).toBe("https://example.com/path");
  });

  it("preserves valid HTTP URLs", () => {
    expect(normalizeWebUrl("http://example.com")).toBe("http://example.com/");
  });

  it("preserves paths, query strings and fragments", () => {
    expect(normalizeWebUrl("example.com/search?q=browser#results"))
      .toBe("https://example.com/search?q=browser#results");
  });

  it("rejects empty input", () => {
    expect(() => normalizeWebUrl("   ")).toThrow("Enter a website address.");
  });

  it.each(["file:///C:/secret.txt", "chrome://settings", "ftp://example.com"])(
    "rejects unsupported protocols: %s",
    (value) => {
      expect(() => normalizeWebUrl(value)).toThrow("Only HTTP and HTTPS navigation is supported.");
    }
  );

  it("rejects malformed addresses", () => {
    expect(() => normalizeWebUrl("https://")).toThrow("Enter a valid website address.");
  });
});
