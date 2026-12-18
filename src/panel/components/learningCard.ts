import type { LearningReview, MemoryCandidate, SkillCandidate } from "../../shared/types";
import { orderedLearningCandidates } from "../../shared/types/learning";
import { actions } from "../store";
import { h } from "../dom";

const KIND_LABEL: Record<string, string> = {
  fact: "fact",
  preference: "preference",
  entity: "entity",
  episode: "episode",
  procedure: "procedure"
};

function checkbox(index: number, ariaLabel: string, boxes: Map<number, HTMLInputElement>): HTMLInputElement {
  const box = h("input", { type: "checkbox", checked: true, "aria-label": ariaLabel });
  box.addEventListener("change", () => {
    const el = box.parentElement;
    if (el) el.classList.toggle("off", !box.checked);
  });
  boxes.set(index, box);
  return box;
}

function memoryRow(candidate: MemoryCandidate, index: number, boxes: Map<number, HTMLInputElement>): HTMLElement {
  return h(
    "label",
    { class: "memory-row" },
    checkbox(index, `Save memory: ${candidate.text}`, boxes),
    h(
      "span",
      { class: "memory-text" },
      h("em", { text: KIND_LABEL[candidate.kind] ?? candidate.kind }),
      document.createTextNode(candidate.text)
    )
  );
}

function skillRow(candidate: SkillCandidate, index: number, boxes: Map<number, HTMLInputElement>): HTMLElement {
  return h(
    "label",
    { class: "memory-row" },
    checkbox(index, `Save skill: ${candidate.name}`, boxes),
    h(
      "span",
      { class: "memory-text" },
      h("strong", { text: candidate.name }),
      document.createTextNode(candidate.whenToUse ? ` — ${candidate.description} (${candidate.whenToUse})` : ` — ${candidate.description}`)
    )
  );
}

/**
 * One review card for everything a finished run suggested. Memories and skills
 * share the same pending entry; each candidate is a checkbox and nothing is
 * written to a store until the user saves.
 */
export function createLearningCard(review: LearningReview): HTMLElement {
  const boxes = new Map<number, HTMLInputElement>();
  const candidates = orderedLearningCandidates(review);
  const sections: HTMLElement[] = [];

  if (review.memories.length) {
    sections.push(h("div", { class: "memory-title", text: `Memories — ${review.memories.length} suggested` }));
    sections.push(
      h(
        "div",
        { class: "memory-rows" },
        ...review.memories.map((candidate, index) => memoryRow(candidate, index, boxes))
      )
    );
  }

  if (review.skills.length) {
    const offset = review.memories.length;
    sections.push(h("div", { class: "memory-title", text: `Skills — ${review.skills.length} suggested` }));
    sections.push(
      h(
        "div",
        { class: "memory-rows" },
        ...review.skills.map((candidate, index) => skillRow(candidate, offset + index, boxes))
      )
    );
  }

  const save = h("button", {
    class: "btn primary",
    type: "button",
    text: "Save selected",
    onclick: () => {
      const selected = candidates
        .map((_candidate, index) => (boxes.get(index)?.checked ? String(index + 1) : null))
        .filter((value): value is string => value !== null);
      actions.saveLearning(selected);
    }
  });

  return h(
    "div",
    { class: "memory-card learning-card" },
    h("div", {
      class: "memory-title",
      text: `Learning from this run — ${review.memories.length} memories, ${review.skills.length} skills`
    }),
    ...sections,
    h(
      "div",
      { class: "row" },
      save,
      h("button", { class: "btn", type: "button", text: "Dismiss all", onclick: () => actions.dismissLearning() })
    )
  );
}
