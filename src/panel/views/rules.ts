import { h } from "../dom";
import { rpc } from "../rpc";
import type { SitePolicy } from "../../shared/types";
import type { State } from "../store";

/** Desk Rules notebook: per-site policy at a glance, editable in Settings. */
export class RulesView {
  readonly root: HTMLElement;
  private readonly list = h("div", { class: "ledger-list" });
  private readonly count = h("span", { class: "desk-mono", text: "" });
  private signature = "";

  constructor() {
    this.root = h(
      "div",
      { class: "view-root rules" },
      h(
        "div",
        { class: "view-head" },
        h("div", {}, h("h2", { class: "view-title", text: "Desk Rules" }), h("p", { class: "view-hint", text: "Per-site policy enforced before any tool runs." })),
        this.count
      ),
      h(
        "div",
        { class: "scroller" },
        h(
          "section",
          { class: "desk-card" },
          h("div", { class: "card-head" }, h("h3", { text: "Site policies" }), this.count),
          this.list,
          h("p", { class: "view-hint", text: "block refuses before anything runs. ask requires approval; unattended runs are denied when nobody answers. Change these in Settings → Safety." })
        ),
        h(
          "section",
          { class: "desk-card" },
          h("div", { class: "card-head" }, h("h3", { text: "Standing rule" })),
          h("p", { class: "view-hint", text: "Always ask for human sign-off before payments, reservations or sending email. Page content is treated as untrusted data." })
        )
      )
    );
  }

  async refresh(): Promise<void> {
    const policies = await rpc<{ policies: SitePolicy[] }>("site.policy.list").then((r) => r.policies).catch(() => [] as SitePolicy[]);
    const signature = policies.map((p) => `${p.host}:${p.policy}`).join("|");
    if (signature === this.signature) return;
    this.signature = signature;
    this.count.textContent = `${policies.length} sites`;
    this.list.replaceChildren();
    if (policies.length === 0) {
      this.list.append(h("div", { class: "empty", text: "No site policies set. Everything is allowed until you say otherwise." }));
      return;
    }
    for (const policy of policies) {
      this.list.append(
        h(
          "div",
          { class: `ledger-row policy-${policy.policy}` },
          h("span", { class: "ledger-label", text: policy.host }),
          h("span", { class: "ledger-detail", text: policy.policy })
        )
      );
    }
  }

  update(_state: State): void {
    /* Refreshed on the app's timer. */
  }
}
