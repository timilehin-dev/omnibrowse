import type { ApprovalRequest } from "../../runtime/policy";
import { h } from "../dom";

export function createApprovalCard(request: ApprovalRequest, respond: (approved: boolean) => void): HTMLElement {
  const detail =
    request.tool + (Object.keys(request.args).length > 0 ? ` ${JSON.stringify(request.args)}` : "");

  return h(
    "div",
    { class: "approval" },
    h("div", { class: "approval-title", text: `Approval needed — ${request.reason}` }),
    h("div", { class: "approval-body", text: detail }),
    h(
      "div",
      { class: "row" },
      h("button", { class: "btn primary", type: "button", text: "Approve", onclick: () => respond(true) }),
      h("button", { class: "btn", type: "button", text: "Deny", onclick: () => respond(false) })
    )
  );
}
