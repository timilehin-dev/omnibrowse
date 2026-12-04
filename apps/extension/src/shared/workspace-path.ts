export function normalizeWorkspacePath(input: unknown, allowRoot = false): string {
  if (typeof input !== "string") throw new Error("A workspace-relative path is required.");
  const value = input.trim().replace(/\\/g, "/");
  if (!value && allowRoot) return "";
  if (!value || value.startsWith("/") || /^[a-z]:/i.test(value) || value.includes("\0")) throw new Error("Workspace paths must be relative to the selected folder.");
  const segments = value.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.includes(":"))) throw new Error("Workspace paths cannot contain empty, dot, parent or drive segments.");
  if (segments.some((segment) => segment.length > 180)) throw new Error("A workspace path segment is too long.");
  return segments.join("/");
}
