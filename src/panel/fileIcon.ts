import { h } from "./dom";

export type FileKind = "pdf" | "doc" | "sheet" | "csv" | "text" | "md" | "json" | "other";

export function fileExtension(name: string): string {
  const extension = String(name ?? "").toLowerCase().split(".").pop() ?? "";
  return /^[a-z0-9]{1,6}$/.test(extension) ? extension : "";
}

export function fileKind(name: string): FileKind {
  switch (fileExtension(name)) {
    case "pdf": return "pdf";
    case "doc":
    case "docx": return "doc";
    case "xls":
    case "xlsx": return "sheet";
    case "csv": return "csv";
    case "md":
    case "markdown": return "md";
    case "json": return "json";
    case "txt":
    case "log": return "text";
    default: return "other";
  }
}

export function fileLabel(name: string): string {
  const extension = fileExtension(name);
  return (extension || "file").toUpperCase().slice(0, 4);
}

/** A compact file-type badge used in the composer, transcript and Clippings. */
export function fileBadge(name: string): HTMLElement {
  return h("span", {
    class: `file-badge kind-${fileKind(name)}`,
    text: fileLabel(name),
    "aria-hidden": "true"
  });
}
