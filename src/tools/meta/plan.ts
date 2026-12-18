import { db } from "../../lib/db";
import type { PlanItem, PlanItemStatus } from "../../runtime/planner";
import { clearPlan, loadPlan, nextPending, planBlock, planProgress, revisePlan, savePlan } from "../../runtime/planner";
import type { ToolDefinition } from "../defs";
import { tool } from "../defs";
import { toolOk, toolFail } from "../defs";

const STATUSES: PlanItemStatus[] = ["pending", "done", "skipped"];

function newId(): string {
  return crypto.randomUUID();
}

function asStatus(value: unknown): PlanItemStatus {
  return STATUSES.includes(String(value) as PlanItemStatus) ? (String(value) as PlanItemStatus) : "pending";
}

function optionalText(value: unknown): string | undefined {
  const text = value ? String(value).trim() : "";
  return text || undefined;
}

function missingEvidence(items: PlanItem[]): string[] {
  return items.filter((item) => item.status === "done" && !item.evidence?.trim()).map((item) => item.id);
}

function evidenceRefusal(ids: string[]) {
  const list = ids.join(", ");
  return toolFail(
    "evidence required",
    `cannot mark done without evidence: ${list}`,
    `Refusing to mark ${list} done without evidence. Observe or verify the result first (page_snapshot, page_text, a read-back, or a successful tool result), then call plan update again with evidence describing exactly what you saw. Example: {"action":"update","ids":["${ids[0]}"],"status":"done","evidence":"the confirmation page showed order #1234"}.`
  );
}

/** Parse the raw items argument into PlanItem rows, dropping malformed entries. */
function asPlanItems(raw: unknown, idPrefix: string): PlanItem[] {
  if (!Array.isArray(raw)) return [];
  const out: PlanItem[] = [];
  raw.forEach((entry, index) => {
    if (!entry || typeof entry !== "object") return;
    const record = entry as Record<string, unknown>;
    const text = String(record.text ?? "").trim();
    if (!text) return;
    const item: PlanItem = {
      id: String(record.id ?? `${idPrefix}${index + 1}`),
      text,
      status: asStatus(record.status),
      updatedAt: Date.now()
    };
    const note = optionalText(record.note);
    if (note) item.note = note;
    const precondition = optionalText(record.precondition);
    if (precondition) item.precondition = precondition;
    const evidence = optionalText(record.evidence);
    if (evidence) item.evidence = evidence;
    const blocker = optionalText(record.blocker);
    if (blocker) item.blocker = blocker;
    out.push(item);
  });
  return out;
}

/** Render the current plan for a tool result. */
function render(plan: Awaited<ReturnType<typeof loadPlan>>, changed = 0): string {
  if (!plan) return "No plan is set for this run yet. Use action \"set\" to create a sub-goal checklist.";
  const block = planBlock(plan);
  const suffix = changed > 0 ? ` (${changed} item${changed === 1 ? "" : "s"} updated)` : "";
  return `${block}\n\nThe full checklist is shown above.${suffix}`;
}

export const TOOLS: ToolDefinition[] = [
  tool("task", "plan", "Keep a resumable sub-goal checklist for a multi-step task. For any work that will take several distinct steps, first create a short plan (3-7 concrete sub-goals in order) so a later step - or a run that resumes after an interruption - knows exactly where it left off. Each item may carry a precondition, the evidence that proves it is done, and a blocker when it is skipped. Mark an item done only after observing or verifying the result, and pass that evidence in the update; a done item without evidence is refused. If an item is not needed or cannot be completed, mark it skipped with a blocker/reason. The plan survives the run and is re-shown on resume; it is a working aid, not the final answer.", "write", "never", {
        action: {
          type: "string",
          enum: ["set", "add", "update", "revise", "show", "clear"],
          description:
            "set replaces the whole plan; add appends items; update marks item ids as done/skipped (done requires evidence); revise drops, splits or reorders items (use after a re-plan or a resume); show prints the plan; clear drops it."
        },
        goal: {
          type: "string",
          description: "For set: a one-line statement of the overall goal the checklist serves."
        },
        items: {
          type: "array",
          description:
            'For set/add: the sub-goals, in the order to do them. Each item is a JSON object { text, id?, status?, note?, precondition?, evidence?, blocker? } where text is one concrete, verifiable step; status is pending|done|skipped; precondition is what must be true first; evidence is what proves it done; blocker is why it was skipped or is blocked. Keep it to 3-7 items.'
        },
        ids: {
          type: "array",
          description: "For update: the item ids to change.",
          items: { type: "string", description: "An item id from the shown checklist." }
        },
        status: {
          type: "string",
          enum: ["pending", "done", "skipped"],
          description: "For update: the state to set the listed ids to. Default done; marking an item done requires evidence."
        },
        note: { type: "string", description: "For update: a short note to attach to the items you are changing." },
        evidence: {
          type: "string",
          description:
            "For update: what you observed or verified that proves the listed items are done. Required when status is done; quote the relevant page/tool result briefly."
        },
        blocker: {
          type: "string",
          description: "For update: why the listed items are skipped or blocked. Recorded on the item and shown in the plan."
        },
        revision: {
          type: "object",
          description:
            'For revise only. A JSON object, exactly one of: { "op": "obsolete", "ids": [item ids] } to drop stale sub-goals; { "op": "split", "id": ..., "into": ["new sub-goal", ...] } to replace one item with several; or { "op": "reorder", "order": [item ids] } to move those items to the front in that order.'
        }
      }, ["action"], async (args, ctx) => {
      const chatId = ctx.run.chatId;
      const action = String(args.action ?? "").trim();
      const existing = await loadPlan(chatId);

      switch (action) {
        case "set": {
          const goal = String(args.goal ?? "").trim();
          const items = asPlanItems(args.items, "s");
          if (items.length === 0) {
            return toolFail("no items", "empty plan", "plan set needs at least one sub-goal in items. Keep it to 3-7 concrete steps in order.");
          }
          const missing = missingEvidence(items);
          if (missing.length > 0) return evidenceRefusal(missing);
          const plan = await savePlan({ chatId, goal, items, updatedAt: 0 });
          return toolOk(`plan set: ${items.length} sub-goals`, render(plan, items.length), { plan });
        }

        case "add": {
          const base = existing ?? (await savePlan({ chatId, goal: "", items: [], updatedAt: 0 }));
          const next = asPlanItems(args.items, `a${Date.now().toString(36)}`);
          if (next.length === 0) {
            return toolFail("no items", "empty add", "plan add needs at least one sub-goal.");
          }
          const missing = missingEvidence(next);
          if (missing.length > 0) return evidenceRefusal(missing);
          const updated = await savePlan({ ...base, items: [...base.items, ...next], updatedAt: 0 });
          return toolOk(`added ${next.length}`, render(updated, next.length), { plan: updated });
        }

        case "update": {
          if (!existing) {
            return toolFail("no plan", "nothing to update", "There is no plan yet. Use action \"set\" first, then update.");
          }
          const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
          if (ids.length === 0) {
            return toolFail("no ids", "ids required", "plan update needs the item ids to change, from the shown checklist.");
          }
          const status = asStatus(args.status ?? "done");
          const note = optionalText(args.note);
          const evidence = optionalText(args.evidence);
          const blocker = optionalText(args.blocker);
          const targets = existing.items.filter((item) => ids.includes(item.id));
          if (targets.length === 0) {
            return toolFail(
              "unknown ids",
              `no plan item matches ${ids.join(", ")}`,
              "Use action \"show\" to see the current item ids, then update one of those."
            );
          }
          if (status === "done") {
            const missing = targets.filter((item) => !(evidence || item.evidence?.trim()));
            if (missing.length > 0) return evidenceRefusal(missing.map((item) => item.id));
          }
          if (status === "skipped") {
            const missing = targets.filter((item) => !(blocker || note || item.blocker?.trim()));
            if (missing.length > 0) {
              const list = missing.map((item) => item.id).join(", ");
              return toolFail(
                "blocker required",
                `cannot skip without a reason: ${list}`,
                `Refusing to skip ${list} without a reason. Pass a blocker (or note) explaining why the item is not needed or cannot be completed, so a resumed run knows not to retry it.`
              );
            }
          }
          let changed = 0;
          const items = existing.items.map((item) => {
            if (!ids.includes(item.id)) return item;
            changed += 1;
            const next: PlanItem = { ...item, status, updatedAt: Date.now() };
            if (note) next.note = note;
            if (evidence) next.evidence = evidence;
            const skipReason = blocker ?? (status === "skipped" ? note : undefined);
            if (skipReason) next.blocker = skipReason;
            else if (status === "done") delete next.blocker;
            return next;
          });
          const plan = await savePlan({ ...existing, items, updatedAt: 0 });
          const { done, total } = planProgress(plan);
          const next = nextPending(plan);
          const tail = total > 0 && next === null && done === total ? " All sub-goals are complete." : next ? ` Next: ${next.text}.` : "";
          return toolOk(`${changed} item${changed === 1 ? "" : "s"} -> ${status}`, `Updated ${changed} sub-goal(s). Progress: ${done}/${total}.${tail}\n\n${planBlock(plan)}`, { plan });
        }

        case "show":
          return toolOk(existing ? "plan shown" : "no plan", render(existing), { plan: existing });

        case "revise": {
          if (!existing) {
            return toolFail("no plan", "nothing to revise", "There is no plan yet. Use action \"set\" first, then revise.");
          }
          const rev = (args.revision ?? {}) as Record<string, unknown>;
          const op = String(rev.op ?? "").trim();
          if (op === "obsolete") {
            const ids = Array.isArray(rev.ids) ? rev.ids.map(String) : [];
            if (ids.length === 0) {
              return toolFail("no ids", "ids required", 'plan revise obsolete needs the item ids in the "ids" field.');
            }
            const plan = await savePlan(revisePlan(existing, { op: "obsolete", ids }));
            const { obsolete } = planProgress(plan);
            return toolOk(`dropped ${ids.length} as obsolete`, `Revised the plan. ${obsolete} sub-goal${obsolete === 1 ? "" : "s"} now obsolete — they will not be retried.\n\n${planBlock(plan)}`, { plan });
          }
          if (op === "split") {
            const id = String(rev.id ?? "").trim();
            const into = Array.isArray(rev.into) ? rev.into.map((entry) => String(entry)).filter(Boolean) : [];
            if (!id || into.length === 0) {
              return toolFail("bad split", "id and into required", 'plan revise split needs the item id and at least one replacement text in "into".');
            }
            const plan = await savePlan(revisePlan(existing, { op: "split", id, into }));
            return toolOk(`split ${id} into ${into.length}`, `Replaced sub-goal ${id} with ${into.length} steps.\n\n${planBlock(plan)}`, { plan });
          }
          if (op === "reorder") {
            const order = Array.isArray(rev.order) ? rev.order.map(String) : [];
            if (order.length === 0) {
              return toolFail("bad reorder", "order required", 'plan revise reorder needs the item ids in the new leading order in the "order" field.');
            }
            const plan = await savePlan(revisePlan(existing, { op: "reorder", order }));
            return toolOk(`reordered ${order.length}`, `Reordered the plan.\n\n${planBlock(plan)}`, { plan });
          }
          return toolFail("unknown revision", op, `plan revise op must be obsolete, split or reorder — got "${op}".`);
        }

        case "clear": {
          await clearPlan(chatId);
          return toolOk("plan cleared", "The plan was dropped. This run now has no checklist.");
        }

        default:
          return toolFail("unknown action", action, `plan supports set, add, update, revise, show, clear - got "${action}".`);
      }
    })
];
