// Per-site policy rows inside Settings.

import type { SitePolicy } from "../../../shared/types";
import { actions } from "../../store";
import { clear, h } from "../../dom";
import { rpc } from "../../rpc";

function policySelect(label: string): HTMLSelectElement {
  const select = h("select", { "aria-label": label });
  for (const value of ["allow", "ask", "block"]) {
    select.append(h("option", { value, text: value }));
  }
  return select;
}

export class SitePoliciesSection {
  readonly root: HTMLElement;
  private readonly list: HTMLElement;
  private readonly hostInput: HTMLInputElement;
  private readonly policySelect: HTMLSelectElement;
  private signature = "";

  constructor() {
    this.list = h("div", { class: "site-list" });
    this.hostInput = h("input", { placeholder: "example.com", "aria-label": "Site host" });
    this.policySelect = policySelect("Policy for the new host");
    this.policySelect.value = "ask";

    const add = h("button", {
      class: "btn",
      type: "button",
      text: "Add",
      onclick: () => {
        const host = this.hostInput.value.trim();
        if (!host) return;
        void rpc("site.policy.set", { host, policy: this.policySelect.value }).then(() => {
          this.hostInput.value = "";
          this.signature = "";
          return this.refresh();
        });
      }
    });

    this.root = h(
      "div",
      { class: "field" },
      h("label", { text: "Site policies" }),
      h("span", {
        class: "help",
        text: "block refuses all automation before any page tool runs. ask requires approval; unattended runs are denied when nobody answers."
      }),
      this.list,
      h("div", { class: "row" }, this.hostInput, this.policySelect, add)
    );
  }

  async refresh(): Promise<void> {
    const { policies } = await rpc<{ policies: SitePolicy[] }>("site.policy.list");
    const signature = policies.map((row) => `${row.host}:${row.policy}`).join("|");
    if (signature === this.signature) return;
    this.signature = signature;
    clear(this.list);

    for (const row of policies) {
      const select = policySelect(`Policy for ${row.host}`);
      select.value = row.policy;
      select.addEventListener("change", () => {
        void rpc("site.policy.set", { host: row.host, policy: select.value }).then(() => {
          this.signature = "";
          return this.refresh();
        });
      });
      const remove = h("button", {
        class: "icon-btn",
        type: "button",
        title: "Remove policy",
        text: "Remove",
        onclick: () => {
          void rpc("site.policy.delete", { host: row.host }).then(() => {
            this.signature = "";
            return this.refresh();
          });
        }
      });
      this.list.append(h("div", { class: "site-row" }, h("span", { class: "site-host", text: row.host }), select, remove));
    }
  }
}
