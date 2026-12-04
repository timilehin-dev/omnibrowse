import type { PageAction, PageSnapshot } from "../shared/messages";

export type AgentRisk = "routine" | "sensitive" | "destructive";
export type ApprovalDecision = "approved" | "rejected";

const DESTRUCTIVE_LANGUAGE = /\b(delete|remove|erase|destroy|discard|unsubscribe|cancel subscription|terminate account|close account|submit order|place order|purchase|buy now|pay now|transfer|send payment|publish|post publicly|send message|send email|invite|grant access|revoke access|change password|reset password|archive|block user|disable account|update billing|download file|export data)\b/i;
const SENSITIVE_FIELD = /\b(password|passcode|one.time.code|verification code|credit card|card number|cvv|cvc|bank account|routing number|security answer|recovery phrase|private key|api key|secret)\b/i;
const COMMIT_ACTION = /\b(submit|confirm|send|publish|post|pay|purchase|buy|transfer|delete|remove|cancel|unsubscribe|invite|grant|revoke|save changes|download|archive|block|disable)\b/i;

export type ActionRiskAssessment = {
  risk: AgentRisk;
  requiresApproval: boolean;
  reason: string;
  targetLabel?: string;
};

export function assessPageActionRisk(action: PageAction, snapshot: PageSnapshot): ActionRiskAssessment {
  if (action.kind === "extract" || action.kind === "wait" || action.kind === "scroll") {
    return { risk: "routine", requiresApproval: false, reason: "Read-only observation or navigation within the page." };
  }

  const targetRef = "elementRef" in action ? action.elementRef : undefined;
  const target = targetRef ? snapshot.interactiveElements.find((item) => item.ref === targetRef) : undefined;
  const label = [target?.label, target?.text, target?.name, target?.placeholder, target?.href].filter(Boolean).join(" ").slice(0, 400);
  const combined = [label, action.kind === "type" ? action.value : "", action.kind === "select" ? action.value : "", action.kind === "press" ? action.key : ""].join(" ");

  if (action.kind === "type" && (target?.type === "password" || SENSITIVE_FIELD.test(label))) {
    return { risk: "sensitive", requiresApproval: true, reason: "This action enters information into a credential or sensitive-data field.", ...(target?.label ? { targetLabel: target.label } : {}) };
  }
  if (DESTRUCTIVE_LANGUAGE.test(combined) || (action.kind === "click" && target?.role === "button" && COMMIT_ACTION.test(label))) {
    return { risk: "destructive", requiresApproval: true, reason: "This action may delete, publish, send, purchase, transfer, change account state or submit a consequential form.", ...(target?.label ? { targetLabel: target.label } : {}) };
  }
  if (action.kind === "press" && action.key.toLowerCase() === "enter") {
    return { risk: "sensitive", requiresApproval: true, reason: "Pressing Enter in this field may submit a form or send information.", ...(target?.label ? { targetLabel: target.label } : {}) };
  }
  return { risk: "routine", requiresApproval: false, reason: "This is an ordinary browser interaction." };
}

export function assessBrowserOperationRisk(kind: string): ActionRiskAssessment {
  if (kind === "close-tab") return { risk: "destructive", requiresApproval: true, reason: "Closing a tab can discard unsaved work." };
  if (kind === "reload-tab") return { risk: "sensitive", requiresApproval: true, reason: "Reloading can discard unsaved page state." };
  if (kind === "download-file") return { risk: "sensitive", requiresApproval: true, reason: "Downloading a file writes data to your device. Confirm the requested file before downloading." };
  if (kind === "inspect-network") return { risk: "sensitive", requiresApproval: true, reason: "Network metadata from this tab will be shared with the configured AI provider." };
  if (kind === "workspace-write") return { risk: "destructive", requiresApproval: true, reason: "This action writes or overwrites a file in your selected workspace." };
  if (kind === "workspace-delete") return { risk: "destructive", requiresApproval: true, reason: "This action permanently deletes a file from your selected workspace." };
  return { risk: "routine", requiresApproval: false, reason: "This browser operation is reversible or observational." };
}
