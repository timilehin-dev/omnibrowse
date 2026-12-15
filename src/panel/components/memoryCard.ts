import type { MemoryReview } from "../../shared/types";
import { actions } from "../store";
import { h } from "../dom";

const KIND_LABEL: Record<string, string> = {
  fact: "fact",
  preference: "preference",
  entity: "entity",
  episode: "episode",
  procedure: "procedure"
};

/**
 * A review card for memories a finished run suggested. Each candidate is a
 * checkbox; Save keeps the ticked ones, Dismiss drops all of them. Nothing is
 * written to the memory store until the user saves.
 */
export function createMemoryCard(review: MemoryReview): HTMLElement {
  const boxes = new Map<number, HTMLInputElement>();

  const rows = review.candidates.map((candidate, index) => {
    const box = h("input", {
      type: "checkbox",
      checked: true,
      "aria-label": `Save memory: ${candidate.text}`
    });
    box.addEventListener("change", () => {
      const el = box.parentElement;
      if (el) el.classList.toggle("off", !box.checked);
    });
    boxes.set(index, box);

    return h(
      "label",
      { class: "memory-row" },
      box,
      h("span", { class: "memory-text" }, h("em", { text: KIND_LABEL[candidate.kind] ?? candidate.kind }), document.createTextNode(candidate.text))
    );
  });

  const save = h("button", {
    class: "btn primary",
    type: "button",
    text: "Save selected",
    onclick: () => {
      const selected = review.candidates
        .map((_candidate, index) => (boxes.get(index)?.checked ? String(index + 1) : null))
        .filter((value): value is string => value !== null);
      actions.saveMemory(selected);
    }
  });

  return h(
    "div",
    { class: "memory-card" },
    h("div", { class: "memory-title", text: `Remember from this run — ${review.candidates.length} suggested` }),
    h("div", { class: "memory-rows" }, ...rows),
    h(
      "div",
      { class: "row" },
      save,
      h("button", { class: "btn", type: "button", text: "Dismiss all", onclick: () => actions.dismissMemory() })
    )
  );
}
