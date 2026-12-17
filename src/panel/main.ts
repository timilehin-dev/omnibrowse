import { App } from "./app";

const root = document.getElementById("root");
if (!root) throw new Error("Panel root element is missing.");

/** Show a readable failure instead of an empty white panel. */
function showFatal(error: unknown): void {
  const message = error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ""}` : String(error);
  const existing = document.getElementById("omnibrowse-fatal");
  if (existing) {
    const body = existing.querySelector("pre");
    if (body) body.textContent = message;
    return;
  }
  const panel = document.createElement("div");
  panel.id = "omnibrowse-fatal";
  panel.className = "fatal";
  const title = document.createElement("strong");
  title.textContent = "OmniBrowse panel error";
  const body = document.createElement("pre");
  body.textContent = message;
  const hint = document.createElement("p");
  hint.textContent = "Reload the side panel. If it repeats, open ⋯ → Download diagnostics or paste this message.";
  const reload = document.createElement("button");
  reload.type = "button";
  reload.className = "btn";
  reload.textContent = "Reload panel";
  reload.addEventListener("click", () => location.reload());
  panel.append(title, body, hint, reload);
  document.body.append(panel);
}

window.addEventListener("error", (event) => showFatal(event.error ?? event.message));
window.addEventListener("unhandledrejection", (event) => showFatal(event.reason));

const app = new App(root);
void app.start().catch(showFatal);
