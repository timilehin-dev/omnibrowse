import { db } from "../../lib/db";
import type { PlanItem, PlanItemStatus } from "../../runtime/planner";
import { clearPlan, loadPlan, nextPending, planBlock, planProgress, revisePlan, savePlan } from "../../runtime/planner";
import type { ToolDefinition } from "../defs";

const STATUSES: PlanItemStatus[] = ["pending", "done", "skipped"];

function newId(): string {
  return crypto.randomUUID();
}

function asStatus(value: unknown): PlanItemStatus {
  return STATUSES.includes(String(value) as PlanItemStatus) ? (String(value) as PlanItemStatus) : "pending";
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
    const note = record.note ? String(record.note).trim() : undefined;
    if (note) item.note = note;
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
  {
    name: "plan",
    group: "task",
    description:
      "Keep a resumable sub-goal checklist for a multi-step task. For any work that will take several distinct steps, first create a short plan (3-7 concrete sub-goals in order) so a later step - or a run that resumes after an interruption - knows exactly where it left off. Tick items as you complete them. The plan survives the run and is re-shown on resume; it is a working aid, not the final answer.",
    effects: "write",
    approval: "never",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["set", "add", "update", "revise", "show", "clear"],
          description:
            "set replaces the whole plan; add appends items; update marks item ids as done/skipped; revise drops, splits or reorders items (use after a re-plan or a resume); show prints the plan; clear drops it."
        },
        goal: {
          type: "string",
          description: "For set: a one-line statement of the overall goal the checklist serves."
        },
        items: {
          type: "array",
          description:
            'For set/add: the sub-goals, in the order to do them. Each item is a JSON object { text, id?, status?, note? } where text is one concrete, verifiable step; status is pending|done|skipped. Keep it to 3-7 items.'
        },
        ids: {
          type: "array",
          description: "For update: the item ids to change.",
          items: { type: "string", description: "An item id from the shown checklist." }
        },
        status: {
          type: "string",
          enum: ["pending", "done", "skipped"],
          description: "For update: the state to set the listed ids to. Default done."
        },
        note: { type: "string", description: "For update: a short note to attach to the items you are changing." },
        revision: {
          type: "object",
          description:
            'For revise only. A JSON object, exactly one of: { "op": "obsolete", "ids": [item ids] } to drop stale sub-goals; { "op": "split", "id": ..., "into": ["new sub-goal", ...] } to replace one item with several; or { "op": "reorder", "order": [item ids] } to move those items to the front in that order.'
        }
      },
      required: ["action"]
    },
    handler: async (args, ctx) => {
      const chatId = ctx.run.chatId;
      const action = String(args.action ?? "").trim();
      const existing = await loadPlan(chatId);

      switch (action) {
        case "set": {
          const goal = String(args.goal ?? "").trim();
          const items = asPlanItems(args.items, "s");
          if (items.length === 0) {
            return {
              ok: false,
              summary: "no items",
              error: "empty plan",
              content: "plan set needs at least one sub-goal in items. Keep it to 3-7 concrete steps in order."
            };
          }
          const plan = await savePlan({ chatId, goal, items, updatedAt: 0 });
          return { ok: true, summary: `plan set: ${items.length} sub-goals`, content: render(plan, items.length), data: { plan } };
        }

        case "add": {
          const base = existing ?? (await savePlan({ chatId, goal: "", items: [], updatedAt: 0 }));
          const next = asPlanItems(args.items, `a${Date.now().toString(36)}`);
          if (next.length === 0) {
            return { ok: false, summary: "no items", error: "empty add", content: "plan add needs at least one sub-goal." };
          }
          const updated = await savePlan({ ...base, items: [...base.items, ...next], updatedAt: 0 });
          return { ok: true, summary: `added ${next.length}`, content: render(updated, next.length), data: { plan: updated } };
        }

        case "update": {
          if (!existing) {
            return { ok: false, summary: "no plan", error: "nothing to update", content: "There is no plan yet. Use action \"set\" first, then update." };
          }
          const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
          if (ids.length === 0) {
            return { ok: false, summary: "no ids", error: "ids required", content: "plan update needs the item ids to change, from the shown checklist." };
          }
          const status = asStatus(args.status ?? "done");
          const note = args.note ? String(args.note).trim() : undefined;
          let changed = 0;
          const items = existing.items.map((item) => {
            if (!ids.includes(item.id)) return item;
            changed += 1;
            return { ...item, status, note: note ?? item.note, updatedAt: Date.now() };
          });
          const plan = await savePlan({ ...existing, items, updatedAt: 0 });
          const { done, total } = planProgress(plan);
          const next = nextPending(plan);
          const tail = total > 0 && next === null && done === total ? " All sub-goals are complete." : next ? ` Next: ${next.text}.` : "";
          return {
            ok: true,
            summary: `${changed} item${changed === 1 ? "" : "s"} -> ${status}`,
            content: `Updated ${changed} sub-goal(s). Progress: ${done}/${total}.${tail}\n\n${planBlock(plan)}`,
            data: { plan }
          };
        }

        case "show":
          return { ok: true, summary: existing ? "plan shown" : "no plan", content: render(existing), data: { plan: existing } };

        case "revise": {
          if (!existing) {
            return { ok: false, summary: "no plan", error: "nothing to revise", content: "There is no plan yet. Use action \"set\" first, then revise." };
          }
          const rev = (args.revision ?? {}) as Record<string, unknown>;
          const op = String(rev.op ?? "").trim();
          if (op === "obsolete") {
            const ids = Array.isArray(rev.ids) ? rev.ids.map(String) : [];
            if (ids.length === 0) {
              return { ok: false, summary: "no ids", error: "ids required", content: 'plan revise obsolete needs the item ids in the "ids" field.' };
            }
            const plan = await savePlan(revisePlan(existing, { op: "obsolete", ids }));
            const { obsolete } = planProgress(plan);
            return { ok: true, summary: `dropped ${ids.length} as obsolete`, content: `Revised the plan. ${obsolete} sub-goal${obsolete === 1 ? "" : "s"} now obsolete — they will not be retried.\n\n${planBlock(plan)}`, data: { plan } };
          }
          if (op === "split") {
            const id = String(rev.id ?? "").trim();
            const into = Array.isArray(rev.into) ? rev.into.map((entry) => String(entry)).filter(Boolean) : [];
            if (!id || into.length === 0) {
              return { ok: false, summary: "bad split", error: "id and into required", content: 'plan revise split needs the item id and at least one replacement text in "into".' };
            }
            const plan = await savePlan(revisePlan(existing, { op: "split", id, into }));
            return { ok: true, summary: `split ${id} into ${into.length}`, content: `Replaced sub-goal ${id} with ${into.length} steps.\n\n${planBlock(plan)}`, data: { plan } };
          }
          if (op === "reorder") {
            const order = Array.isArray(rev.order) ? rev.order.map(String) : [];
            if (order.length === 0) {
              return { ok: false, summary: "bad reorder", error: "order required", content: 'plan revise reorder needs the item ids in the new leading order in the "order" field.' };
            }
            const plan = await savePlan(revisePlan(existing, { op: "reorder", order }));
            return { ok: true, summary: `reordered ${order.length}`, content: `Reordered the plan.\n\n${planBlock(plan)}`, data: { plan } };
          }
          return { ok: false, summary: "unknown revision", error: op, content: `plan revise op must be obsolete, split or reorder — got "${op}".` };
        }

        case "clear": {
          await clearPlan(chatId);
          return { ok: true, summary: "plan cleared", content: "The plan was dropped. This run now has no checklist." };
        }

        default:
          return { ok: false, summary: "unknown action", error: action, content: `plan supports set, add, update, revise, show, clear - got "${action}".` };
      }
    }
  }
];
