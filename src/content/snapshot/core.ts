// Element registry and role/name inference for the content snapshot.

import { collapseWhitespace } from "../../lib/text";
import { isVisible, walkDeep } from "../dom";

export const SKIP_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "HEAD",
  "META",
  "LINK",
  "TITLE",
  "SVG",
  "PATH",
  "G",
  "DEFS",
  "CLIPPATH",
  "USE",
  "SYMBOL",
  "CANVAS",
  "BR",
  "WBR"
]);

export const SEMANTIC_ROLES = new Set([
  "heading",
  "list",
  "listitem",
  "table",
  "row",
  "cell",
  "form",
  "navigation",
  "main",
  "banner",
  "contentinfo",
  "complementary",
  "article",
  "region",
  "dialog",
  "alert",
  "status",
  "tabpanel",
  "menu",
  "menubar",
  "toolbar",
  "tree",
  "grid",
  "figure"
]);

export const LEAF_CONTROLS = new Set(["input", "select", "textarea", "file", "slider", "spinbutton", "listbox"]);

export const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "checkbox",
  "radio",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "switch",
  "textbox",
  "searchbox",
  "combobox",
  "slider",
  "spinbutton",
  "treeitem",
  "file"
]);

const MAX_REFS = 4000;

export type RefDescriptor = { role: string; name: string; tag: string };

export type RefRegistry = {
  generation: number;
  byRef: Map<string, Element>;
  byEl: WeakMap<Element, string>;
  descriptors: Map<string, RefDescriptor>;
  counter: number;
};

export type ResolvedRef = { el: Element; recovered: boolean };

export function createRegistry(): RefRegistry {
  return { generation: 0, byRef: new Map(), byEl: new WeakMap(), descriptors: new Map(), counter: 0 };
}

function trimRegistry(registry: RefRegistry): void {
  while (registry.byRef.size > MAX_REFS) {
    const oldest = registry.byRef.keys().next().value as string | undefined;
    if (oldest === undefined) return;
    registry.byRef.delete(oldest);
    registry.descriptors.delete(oldest);
  }
}

export function refFor(registry: RefRegistry, el: Element, descriptor: RefDescriptor): string {
  const existing = registry.byEl.get(el);
  if (existing) return existing;
  const ref = `e${++registry.counter}`;
  registry.byEl.set(el, ref);
  registry.byRef.set(ref, el);
  registry.descriptors.set(ref, descriptor);
  trimRegistry(registry);
  return ref;
}

export function refOf(registry: RefRegistry, el: Element): string | null {
  return registry.byEl.get(el) ?? null;
}

function findByDescriptor(descriptor: RefDescriptor): Element[] {
  const out: Element[] = [];
  walkDeep(document.body ?? document.documentElement, (el) => {
    if (out.length >= 8) return false;
    if (el.tagName.toLowerCase() !== descriptor.tag) return;
    if (!isVisible(el)) return;
    if (implicitRole(el) !== descriptor.role) return;
    if (accessibleName(el) !== descriptor.name) return;
    out.push(el);
  });
  return out;
}

/**
 * Resolves a reference. If the node was replaced by a re-render but exactly one
 * element still matches its role, name and tag, that element is adopted so an
 * SPA update does not invalidate the agent's plan.
 */
export function resolveRef(registry: RefRegistry, ref: string): ResolvedRef {
  const el = registry.byRef.get(ref);
  if (el && el.isConnected) return { el, recovered: false };
  if (el) registry.byRef.delete(ref);

  const descriptor = registry.descriptors.get(ref);
  if (descriptor) {
    const matches = findByDescriptor(descriptor);
    const unique = matches[0];
    if (matches.length === 1 && unique) {
      registry.byRef.set(ref, unique);
      return { el: unique, recovered: true };
    }
    if (matches.length > 1) {
      throw new Error(
        `${ref} (${descriptor.role} "${descriptor.name}") was replaced by the page, and ${matches.length} elements now match that description. Call page_snapshot or page_find to pick the right one.`
      );
    }
    throw new Error(
      `${ref} (${descriptor.role} "${descriptor.name}") is no longer on the page. Call page_snapshot to see the current state before acting.`
    );
  }

  throw new Error(
    `Unknown element reference ${ref}. It may belong to a different page or frame. Call page_snapshot to get current references.`
  );
}

export function tagOf(el: Element): string {
  return el.tagName.toUpperCase();
}

export function implicitRole(el: Element): string {
  const explicit = el.getAttribute("role");
  if (explicit) return explicit.split(/\s+/)[0] ?? "generic";
  const tag = tagOf(el);
  switch (tag) {
    case "A":
      return el.hasAttribute("href") ? "link" : "generic";
    case "BUTTON":
      return "button";
    case "INPUT": {
      const type = (el.getAttribute("type") ?? "text").toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "file") return "file";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "search") return "searchbox";
      if (type === "submit" || type === "button" || type === "reset" || type === "image") return "button";
      return "textbox";
    }
    case "TEXTAREA":
      return "textbox";
    case "SELECT":
      return el.hasAttribute("multiple") ? "listbox" : "combobox";
    case "IMG":
      return "img";
    case "H1":
    case "H2":
    case "H3":
    case "H4":
    case "H5":
    case "H6":
      return "heading";
    case "UL":
    case "OL":
      return "list";
    case "LI":
      return "listitem";
    case "TABLE":
      return "table";
    case "TR":
      return "row";
    case "TD":
    case "TH":
      return "cell";
    case "FORM":
      return "form";
    case "NAV":
      return "navigation";
    case "MAIN":
      return "main";
    case "HEADER":
      return "banner";
    case "FOOTER":
      return "contentinfo";
    case "ASIDE":
      return "complementary";
    case "ARTICLE":
      return "article";
    case "SECTION":
      return "region";
    case "DIALOG":
      return "dialog";
    case "SUMMARY":
      return "button";
    case "DETAILS":
      return "group";
    case "IFRAME":
      return "iframe";
    case "P":
      return "paragraph";
    case "LABEL":
      return "label";
    case "HR":
      return "separator";
    case "OPTION":
      return "option";
    default:
      return "generic";
  }
}

export function isInteractive(el: Element): boolean {
  const tag = tagOf(el);
  if (tag === "A" && el.hasAttribute("href")) return true;
  if (tag === "BUTTON" || tag === "SELECT" || tag === "TEXTAREA" || tag === "SUMMARY") return true;
  if (tag === "INPUT") return (el.getAttribute("type") ?? "text").toLowerCase() !== "hidden";
  if (el.hasAttribute("onclick")) return true;
  const role = el.getAttribute("role");
  if (role && INTERACTIVE_ROLES.has(role)) return true;
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  const tabindex = el.getAttribute("tabindex");
  if (tabindex !== null && tabindex !== "-1") return true;
  return false;
}

export function accessibleName(el: Element): string {
  const aria = el.getAttribute("aria-label");
  if (aria?.trim()) return collapseWhitespace(aria).slice(0, 160);

  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => el.ownerDocument.getElementById(id)?.textContent ?? "")
      .join(" ");
    if (text.trim()) return collapseWhitespace(text).slice(0, 160);
  }

  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    const labels = el.labels;
    if (labels && labels.length > 0) {
      const text = collapseWhitespace(labels[0]?.textContent ?? "");
      if (text) return text.slice(0, 160);
    }
    if (el instanceof HTMLInputElement) {
      const type = (el.type ?? "").toLowerCase();
      if ((type === "submit" || type === "button" || type === "reset") && el.value.trim()) {
        return el.value.trim().slice(0, 160);
      }
    }
    const placeholder = el.getAttribute("placeholder");
    if (placeholder?.trim()) return collapseWhitespace(placeholder).slice(0, 160);
  }

  const alt = el.getAttribute("alt");
  if (alt?.trim()) return collapseWhitespace(alt).slice(0, 160);

  const title = el.getAttribute("title");
  if (title?.trim()) return collapseWhitespace(title).slice(0, 160);

  const text = collapseWhitespace(el.textContent ?? "");
  return text.slice(0, 160);
}

export function valueOf(el: Element): string | undefined {
  if (el instanceof HTMLInputElement) {
    const type = (el.type ?? "text").toLowerCase();
    if (type === "password") return undefined;
    if (type === "checkbox" || type === "radio") return undefined;
    return el.value ? el.value.slice(0, 120) : undefined;
  }
  if (el instanceof HTMLTextAreaElement) return el.value ? el.value.slice(0, 120) : undefined;
  if (el instanceof HTMLSelectElement) {
    const selected = el.selectedOptions[0];
    return selected ? collapseWhitespace(selected.textContent ?? "").slice(0, 120) : undefined;
  }
  return undefined;
}

export function optionsOf(el: Element): string[] | undefined {
  if (!(el instanceof HTMLSelectElement)) return undefined;
  const labels = Array.from(el.options)
    .slice(0, 20)
    .map((option) => collapseWhitespace(option.textContent ?? ""))
    .filter(Boolean);
  return labels.length > 0 ? labels : undefined;
}

export function flagsOf(el: Element): string[] {
  const flags: string[] = [];
  const html = el as HTMLElement;
  if (el instanceof HTMLInputElement || el instanceof HTMLButtonElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
    if (el.disabled) flags.push("disabled");
    if (el instanceof HTMLInputElement && el.readOnly) flags.push("readonly");
    if (el instanceof HTMLInputElement && el.required) flags.push("required");
    if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") && el.checked) flags.push("checked");
    if (el instanceof HTMLSelectElement && el.multiple) flags.push("multiple");
  } else if (el.getAttribute("aria-disabled") === "true") {
    flags.push("disabled");
  }
  const expanded = el.getAttribute("aria-expanded");
  if (expanded) flags.push(`expanded=${expanded}`);
  if (el.getAttribute("aria-selected") === "true") flags.push("selected");
  if (el.getAttribute("aria-invalid") === "true") flags.push("invalid");
  if (el.getAttribute("contenteditable") === "true" || html.isContentEditable) flags.push("editable");

  const rect = el.getBoundingClientRect();
  if (rect.bottom < 0 || rect.top > window.innerHeight) flags.push("below-fold");
  if (rect.right < 0 || rect.left > window.innerWidth) flags.push("offscreen");
  return flags;
}

export function hasElementChildren(el: Element): boolean {
  for (const child of el.children) {
    if (!SKIP_TAGS.has(tagOf(child))) return true;
  }
  return false;
}
