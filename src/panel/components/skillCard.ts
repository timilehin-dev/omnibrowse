import type { SkillReview } from "../../shared/types";
import { actions } from "../store";
import { h } from "../dom";

/**
 * Review card for skills a finished run suggested. Each candidate is a
 * checkbox; Save keeps the ticked ones, Dismiss drops all of them. Nothing
 * reaches the skill library until the user saves.
 */
export function createSkillCard(review: SkillReview): HTMLElement {
  const boxes = new Map<number, HTMLInputElement>();

  const rows = review.candidates.map((candidate, index) => {
    const box = h("input", {
      type: "checkbox",
      checked: true,
      "aria-label": `Save skill: ${candidate.name}`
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
      h(
        "span",
        { class: "memory-text" },
        h("strong", { text: candidate.name }),
        document.createTextNode(candidate.whenToUse ? ` — ${candidate.description} (${candidate.whenToUse})` : ` — ${candidate.description}`)
      )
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
      actions.saveSkill(selected);
    }
  });

  return h(
    "div",
    { class: "memory-card skill-card" },
    h("div", { class: "memory-title", text: `Save a skill from this run — ${review.candidates.length} suggested` }),
    h("div", { class: "memory-rows" }, ...rows),
    h(
      "div",
      { class: "row" },
      save,
      h("button", { class: "btn", type: "button", text: "Dismiss all", onclick: () => actions.dismissSkill() })
    )
  );
}
