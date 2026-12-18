import { readFileSync } from "node:fs";

/** The concatenated panel stylesheet, in the order the build emits it. */
export function readPanelCss(): string {
  const index = readFileSync("src/panel/styles/index.css", "utf8");
  return [...index.matchAll(/@import "\.\/(.+?)\.css";/g)]
    .map((match) => readFileSync(`src/panel/styles/${match[1]}.css`, "utf8"))
    .join("\n");
}

/** Every chat view source file, joined in one string. */
export function readChatView(): string {
  return ["index", "message", "composer"]
    .map((name) => readFileSync(`src/panel/views/chat/${name}.ts`, "utf8"))
    .join("\n");
}

/** Every agent runtime source file, joined in one string. */
export function readAgent(): string {
  const files = [
    "src/runtime/agent.ts",
    "src/runtime/agent/helpers.ts",
    "src/runtime/agent/session.ts",
    "src/runtime/agent/types.ts",
    "src/runtime/agent/loop/index.ts",
    "src/runtime/agent/loop/state.ts",
    "src/runtime/agent/loop/seed.ts",
    "src/runtime/agent/loop/request.ts",
    "src/runtime/agent/loop/execute.ts",
    "src/runtime/agent/loop/finish.ts"
  ];
  return files.map((file) => readFileSync(file, "utf8")).join("\n");
}
