import type { HandoffAction, HandoffRequest } from "../../shared/types";
import { h } from "../dom";

const REASON_LABEL: Record<HandoffRequest["reason"], string> = {
  login: "Sign in",
  "2fa": "Two-factor step",
  payment: "Payment",
  other: "Your turn"
};

export function createHandoffCard(request: HandoffRequest, respond: (action: HandoffAction) => void): HTMLElement {
  return h(
    "div",
    { class: "approval handoff" },
    h("div", { class: "approval-title", text: `Your turn — ${REASON_LABEL[request.reason]}` }),
    h("div", { class: "approval-body", text: request.instruction }),
    h("div", { class: "handoff-note", text: "Complete this in the tab. OmniBrowse never sees or stores what you type." }),
    h(
      "div",
      { class: "row" },
      h("button", { class: "btn primary", type: "button", text: "I'm done — continue", onclick: () => respond("continue") }),
      h("button", { class: "btn", type: "button", text: "Stop run", onclick: () => respond("cancel") })
    )
  );
}
