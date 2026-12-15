import { actions, store, type State, type View } from "./store";
import { h } from "./dom";
import { ChatView } from "./views/chat";
import { HistoryView } from "./views/history";
import { SettingsView } from "./views/settings";
import { JobsView } from "./views/jobs";
import { ArtifactsView } from "./views/artifacts";
import { OnboardingView } from "./views/onboarding";

export class App {
  private readonly chat = new ChatView();
  private readonly history = new HistoryView();
  private readonly jobs = new JobsView();
  private readonly artifacts = new ArtifactsView();
  private readonly onboarding: OnboardingView;
  private settings: SettingsView | null = null;
  private readonly loading: HTMLElement;
  private readonly viewHost: HTMLElement;
  private readonly buttons = new Map<View, HTMLButtonElement>();
  private frame = 0;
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
      this.onboarding.root
    );

    const topbar = h(
      "header",
      { class: "topbar" },
      h("div", { class: "brand" }, h("span", { class: "brand-mark" }), document.createTextNode("OmniBrowse")),
      this.topButton("chat-new", "New", () => actions.newChat()),
      this.topButton("history", "History", () => actions.setView(store.get().view === "history" ? "chat" : "history")),
      this.topButton("jobs", "Jobs", () => actions.setView(store.get().view === "jobs" ? "chat" : "jobs")),
      this.topButton("settings", "Settings", () =>
        actions.setView(store.get().view === "settings" ? "chat" : "settings")
      )
    );

    host.replaceChildren(h("div", { class: "app" }, topbar, this.viewHost));
  }

  private topButton(id: View | "chat-new", label: string, onClick: () => void): HTMLButtonElement {
    const button = h("button", { class: "icon-btn", type: "button", title: label, text: label, onclick: onClick });
    if (id !== "chat-new") this.buttons.set(id, button);
    return button;
  }

  async start(): Promise<void> {
    store.subscribe(() => this.schedule());
    await actions.init();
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

  private render(state: State): void {
    if (!state.ready) return;
    this.loading.hidden = true;

    for (const [view, button] of this.buttons) {
      button.setAttribute("aria-pressed", String(state.view === view));
    }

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
    this.artifacts.root.classList.toggle("active", state.view === "jobs");
    this.settings?.root.classList.toggle("active", state.view === "settings");

    this.chat.update(state);
    if (state.view === "history") this.history.update(state);
    if (state.view === "jobs") {
      this.jobs.update(state);
      this.artifacts.update(state);
    }
    if (state.view === "settings") this.settings?.update();

    if (state.view !== this.lastView) {
      this.lastView = state.view;
      if (state.view === "chat") this.chat.focus();
    }
  }
}
