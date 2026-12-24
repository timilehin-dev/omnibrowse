import { actions, store, type State, type View } from "./store";
import { h } from "./dom";
import { ChatView } from "./views/chat";
import { HistoryView } from "./views/history";
import { SettingsView } from "./views/settings";
import { JobsView } from "./views/jobs";
import { ArtifactsView } from "./views/artifacts";
import { OnboardingView } from "./views/onboarding";
import { LedgerView } from "./views/ledger";
import { RulesView } from "./views/rules";
import { Journal } from "./components/journal";
import { downloadRunReport } from "./report";
import { downloadDiagnostics } from "./diagnostics";
import { db } from "../lib/db";
import { userArtifacts } from "../lib/artifacts";
import { rpc } from "./rpc";
import type { Artifact, Memory, SitePolicy, Skill } from "../shared/types";

const NOTEBOOKS: Array<{ view: View; label: string }> = [
  { view: "chat", label: "Desk" },
  { view: "history", label: "History" },
  { view: "jobs", label: "Runs" },
  { view: "ledger", label: "Ledger" },
  { view: "clippings", label: "Clippings" },
  { view: "rules", label: "Rules" },
  { view: "settings", label: "Settings" }
];

/** One compact surface: nameplate, view dropdown, work area, live journal. */
export class App {
  private readonly chat = new ChatView();
  private readonly history = new HistoryView();
  private readonly jobs = new JobsView();
  private readonly artifacts = new ArtifactsView();
  private readonly ledger = new LedgerView();
  private readonly rules = new RulesView();
  private readonly journal = new Journal();
  private readonly onboarding: OnboardingView;
  private settings: SettingsView | null = null;
  private readonly loading: HTMLElement;
  private readonly viewHost: HTMLElement;
  private readonly statusDot = h("span", { class: "status-dot", title: "Idle", "aria-label": "Agent idle" });
  private readonly statusLabel = h("span", { class: "status-label", text: "Idle" });
  private readonly viewTabs = new Map<View, { root: HTMLButtonElement; count: HTMLElement }>();
  private readonly menu = h("div", { class: "menu", hidden: true });
  private readonly pauseItem = h("button", { class: "menu-item", type: "button", text: "Pause run" });
  private readonly themeItem = h("button", { class: "menu-item", type: "button", text: "Dusk theme" });
  private readonly reportItem = h("button", { class: "menu-item", type: "button", text: "Export report" });
  private readonly diagnosticsItem = h("button", { class: "menu-item", type: "button", text: "Download diagnostics" });
  private counts = { memories: 0, skills: 0, artifacts: 0, policies: 0 };
  private frame = 0;
  private timer = 0;
  private lastView: View | null = null;

  constructor(host: HTMLElement) {
    this.loading = h("div", { class: "empty" }, h("p", { text: "Loading…" }));
    this.onboarding = new OnboardingView(() => actions.setView("settings"));
    this.viewHost = h(
      "div",
      { class: "view-host" },
      this.loading,
      this.chat.root,
      this.history.root,
      this.jobs.root,
      this.artifacts.root,
      this.ledger.root,
      this.rules.root,
      this.onboarding.root
    );

    const tabs = h("nav", { class: "view-tabs", "aria-label": "Desk views" });
    for (const item of NOTEBOOKS) {
      const count = h("span", { class: "view-tab-count", text: "" });
      const tab = h(
        "button",
        {
          class: "view-tab",
          type: "button",
          "data-view": item.view,
          onclick: () => actions.setView(item.view)
        },
        h("span", { text: item.label }),
        count
      );
      this.viewTabs.set(item.view, { root: tab, count });
      tabs.append(tab);
    }

    this.pauseItem.addEventListener("click", () => {
      actions.stop();
      this.menu.hidden = true;
    });
    this.themeItem.addEventListener("click", () => {
      const dark = document.body.classList.toggle("ink");
      this.themeItem.textContent = dark ? "Paper light" : "Dusk theme";
      this.menu.hidden = true;
    });
    this.reportItem.addEventListener("click", () => {
      const state = store.get();
      if (state.run) {
        try {
          downloadRunReport(state.run, state.messages, state.settings);
        } catch {
          /* a download failure is non-fatal */
        }
      }
      this.menu.hidden = true;
    });
    this.diagnosticsItem.addEventListener("click", () => {
      void downloadDiagnostics({ state: store.get() }).catch(() => undefined);
      this.menu.hidden = true;
    });
    this.menu.append(this.pauseItem, this.themeItem, this.reportItem, this.diagnosticsItem);

    const nameplate = h(
      "header",
      { class: "nameplate" },
      h("span", { class: "brand-mark", text: "◈", "aria-hidden": "true" }),
      h("span", { class: "brand-name", text: "OmniBrowse" }),
      this.statusDot,
      this.statusLabel,
      h("span", { class: "nameplate-spacer" }),
      h("button", {
        class: "icon-btn small",
        type: "button",
        text: "+",
        title: "New task",
        "aria-label": "New task",
        onclick: () => actions.newChat()
      }),
      h("button", {
        class: "icon-btn small",
        type: "button",
        text: "⋯",
        title: "More",
        "aria-label": "More actions",
        "aria-expanded": "false",
        onclick: (event: Event) => {
          event.stopPropagation();
          this.menu.hidden = !this.menu.hidden;
          (event.currentTarget as HTMLElement).setAttribute("aria-expanded", String(!this.menu.hidden));
        }
      }),
      this.menu
    );

    host.replaceChildren(h("div", { class: "app" }, nameplate, tabs, this.viewHost, this.journal.root));
    document.addEventListener("click", () => {
      this.menu.hidden = true;
    });
  }

  async start(): Promise<void> {
    store.subscribe(() => this.schedule());
    await actions.init();
    await this.refresh();
    this.timer = window.setInterval(() => void this.refresh(), 2500);
    this.schedule();
    this.chat.focus();
  }

  private schedule(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.render(store.get());
    });
  }

  private async refresh(): Promise<void> {
    const [memories, skills, artifacts, policies] = await Promise.all([
      db.all<Memory>("memories").catch(() => [] as Memory[]),
      db.all<Skill>("skills").catch(() => [] as Skill[]),
      db.all<Artifact>("artifacts").catch(() => [] as Artifact[]),
      rpc<{ policies: SitePolicy[] }>("site.policy.list").then((r) => r.policies).catch(() => [] as SitePolicy[])
    ]);
    this.counts = { memories: memories.length, skills: skills.length, artifacts: userArtifacts(artifacts).length, policies: policies.length };
    await Promise.all([this.ledger.refresh(), this.rules.refresh(), this.artifacts.refresh(), actions.refreshPlan()]);
    this.render(store.get());
  }

  private render(state: State): void {
    if (!state.ready) return;
    this.loading.hidden = true;

    const statusText =
      state.status === "idle"
        ? "Idle"
        : state.status === "waiting-approval"
          ? "Approval"
          : state.status === "waiting-handoff"
            ? "Your turn"
            : state.status;
    this.statusDot.title = statusText;
    this.statusDot.setAttribute("aria-label", `Agent ${statusText}`);
    this.statusDot.classList.toggle("busy", state.status !== "idle");
    this.statusLabel.textContent = statusText;

    const countFor = (view: View): string => {
      switch (view) {
        case "history": return String(state.chats.length);
        case "jobs": return String(state.jobs.length + state.tasks.length);
        case "ledger": return String(this.counts.memories + this.counts.skills);
        case "clippings": return String(this.counts.artifacts);
        case "rules": return String(this.counts.policies);
        default: return "";
      }
    };
    for (const item of NOTEBOOKS) {
      const tab = this.viewTabs.get(item.view);
      if (!tab) continue;
      const count = countFor(item.view);
      tab.count.textContent = count;
      tab.count.hidden = !count;
      const active = state.view === item.view;
      tab.root.classList.toggle("active", active);
      tab.root.setAttribute("aria-current", active ? "page" : "false");
    }

    this.pauseItem.textContent = state.status === "idle" && !state.sending ? "Pause run (idle)" : "Pause run";
    (this.pauseItem as HTMLButtonElement).disabled = state.status === "idle" && !state.sending;
    this.reportItem.hidden = !state.run || state.messages.length === 0;

    if (state.view === "settings" && !this.settings) {
      this.settings = new SettingsView();
      this.viewHost.append(this.settings.root);
    }

    const needsOnboarding = !state.settings.apiKey.trim();
    const showChat = state.view === "chat" && !needsOnboarding;
    this.chat.root.classList.toggle("active", showChat);
    this.onboarding.root.classList.toggle("active", state.view === "chat" && needsOnboarding);
    this.history.root.classList.toggle("active", state.view === "history");
    this.jobs.root.classList.toggle("active", state.view === "jobs");
    this.artifacts.root.classList.toggle("active", state.view === "clippings");
    this.ledger.root.classList.toggle("active", state.view === "ledger");
    this.rules.root.classList.toggle("active", state.view === "rules");
    this.settings?.root.classList.toggle("active", state.view === "settings");

    this.chat.update(state);
    if (state.view === "history") this.history.update(state);
    if (state.view === "jobs") this.jobs.update(state);
    if (state.view === "clippings") this.artifacts.update(state);
    if (state.view === "ledger") this.ledger.update(state);
    if (state.view === "rules") this.rules.update(state);
    if (state.view === "settings") this.settings?.update();
    this.journal.root.hidden = state.settings.showActivity !== true;
    this.journal.update(state);

    if (state.view !== this.lastView) {
      this.lastView = state.view;
      if (state.view === "chat") this.chat.focus();
    }
  }
}
