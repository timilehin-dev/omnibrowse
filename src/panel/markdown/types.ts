// Block and alignment shapes shared by the markdown renderer.

export type Align = "left" | "center" | "right" | null;

export type Block =
  | { kind: "code"; text: string }
  | { kind: "math"; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "quote"; text: string }
  | { kind: "table"; head: string[]; align: Align[]; rows: string[][] }
  | { kind: "rule" }
  | { kind: "para"; text: string };
