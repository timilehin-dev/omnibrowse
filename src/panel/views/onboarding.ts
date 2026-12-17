import { actions } from "../store";
import { h } from "../dom";

const CAPABILITIES = [
  "Read the page you are on and answer questions about it.",
  "Click, type and navigate across tabs to finish a task.",
  "Run longer work in the background and report back.",
  "Remember preferences and site rules for next time."
];

export class OnboardingView {
  readonly root: HTMLElement;

  constructor(onDone: () => void) {
    const openSettings = h("button", {
      class: "btn",
      type: "button",
      text: "Open settings",
      "aria-label": "Open settings to connect a model",
      onclick: () => {
        onDone();
        actions.setView("settings");
      }
    });

    const capabilities = h(
      "div",
      { class: "prose" },
      h("ul", {}, ...CAPABILITIES.map((line) => h("li", { text: line })))
    );

    const getStarted = h("button", {
      class: "btn primary",
      type: "button",
      text: "Get started",
      "aria-label": "Get started with OmniBrowse",
      onclick: onDone
    });

    this.root = h(
      "div",
      { class: "view-root" },
      h(
        "div",
        { class: "scroller" },
        h(
          "div",
          { class: "form" },
          h("h2", { style: { fontSize: "16px", fontWeight: "600", margin: "0" }, text: "Welcome to OmniBrowse" }),
          h("div", {
            class: "help",
            text: "OmniBrowse is an AI agent that works inside your browser. You describe what you want in plain language and it reads pages, clicks, types and checks the result, asking before anything irreversible."
          }),

          h("div", { class: "section-title", text: "Step 1 · What this is" }),
          h("div", {
            class: "help",
            text: "Everything runs in this side panel. Conversations, settings and page access stay on this device unless your model endpoint is remote."
          }),

          h("div", { class: "section-title", text: "Step 2 · Connect a model" }),
          h("div", {
            class: "help",
            text: "Add the base URL, API key and model name of any OpenAI-compatible endpoint. The key is stored locally and never synced."
          }),
          openSettings,

          h("div", { class: "section-title", text: "Step 3 · What it can do" }),
          capabilities,

          h("div", { class: "save-bar" }, getStarted)
        )
      )
    );
  }
}
