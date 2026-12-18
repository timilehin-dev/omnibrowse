import { readFileSync } from "node:fs";

/** The concatenated panel stylesheet, in the order the build emits it. */
export function readPanelCss(): string {
  const index = readFileSync("src/panel/styles/index.css", "utf8");
  return [...index.matchAll(/@import "\.\/(.+?)\.css";/g)]
    .map((match) => readFileSync(`src/panel/styles/${match[1]}.css`, "utf8"))
    .join("\n");
}
