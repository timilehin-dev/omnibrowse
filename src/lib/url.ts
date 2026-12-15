const BLOCKED_PROTOCOLS = new Set(["javascript:", "data:", "blob:", "chrome:", "chrome-extension:", "edge:", "about:"]);

export function normalizeUrl(input: string, base?: string): string {
  const raw = input.trim();
  if (!raw) throw new Error("A URL is required.");
  let url: URL;
  try {
    url = base ? new URL(raw, base) : new URL(raw);
  } catch {
    url = new URL(`https://${raw}`);
  }
  if (!/^https?:$/.test(url.protocol) && url.protocol !== "file:") {
    throw new Error(`Refusing to navigate to ${url.protocol} — only http, https and file are supported.`);
  }
  if (BLOCKED_PROTOCOLS.has(url.protocol)) {
    throw new Error(`Refusing to navigate to ${url.protocol}`);
  }
  return url.toString();
}

export function isScriptableUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^https?:/.test(url) || url.startsWith("file://");
}

export function hostOf(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

export function displayUrl(url: string | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}${parsed.search}`.slice(0, 160);
  } catch {
    return url.slice(0, 160);
  }
}
