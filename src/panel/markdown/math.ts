// Math rendering: $...$ and $$...$$ into DOM nodes.

const MATH_SYMBOLS: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", zeta: "ζ", eta: "η", theta: "θ",
  iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ",
  tau: "τ", upsilon: "υ", phi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  times: "×", div: "÷", pm: "±", mp: "∓", cdot: "·", ast: "∗", le: "≤", leq: "≤", ge: "≥", geq: "≥",
  ne: "≠", neq: "≠", approx: "≈", sim: "∼", equiv: "≡", propto: "∝", to: "→", rightarrow: "→",
  leftarrow: "←", infty: "∞", sum: "∑", prod: "∏", int: "∫", partial: "∂", nabla: "∇", in: "∈",
  notin: "∉", subset: "⊂", supset: "⊃", cup: "∪", cap: "∩", emptyset: "∅", forall: "∀", exists: "∃",
  neg: "¬", land: "∧", lor: "∨", ldots: "…", cdots: "⋯", angle: "∠", degree: "°", dollar: "$",
  R: "ℝ", N: "ℕ", Z: "ℤ", Q: "ℚ", C: "ℂ"
};

export function readGroup(source: string, start: number): { body: string; next: number } {
  if (source[start] !== "{") return { body: source[start] ?? "", next: start + 1 };
  let depth = 1;
  let index = start + 1;
  while (index < source.length && depth > 0) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}") depth -= 1;
    if (depth > 0) index += 1;
  }
  return { body: source.slice(start + 1, Math.max(start + 1, index)), next: index + 1 };
}

/** Convert the useful subset of TeX into styled HTML nodes, never raw markup. */
export function mathNodes(source: string, frag: DocumentFragment): void {
  let index = 0;
  while (index < source.length) {
    const char = source[index] ?? "";

    if (char === "\\") {
      const rest = source.slice(index + 1);
      const command = /^[A-Za-z]+/.exec(rest)?.[0] ?? rest.slice(0, 1);
      index += 1 + command.length;

      if (command === "frac" || command === "dfrac" || command === "tfrac") {
        const top = readGroup(source, index);
        const bottom = readGroup(source, top.next);
        const frac = document.createElement("span");
        frac.className = "math-frac";
        const numerator = document.createElement("span");
        const denominator = document.createElement("span");
        mathNodes(top.body, numerator as unknown as DocumentFragment);
        mathNodes(bottom.body, denominator as unknown as DocumentFragment);
        frac.append(numerator, denominator);
        frag.append(frac);
        index = bottom.next;
        continue;
      }

      if (command === "sqrt") {
        const radicand = readGroup(source, index);
        const root = document.createElement("span");
        root.className = "math-sqrt";
        const inner = document.createElement("span");
        mathNodes(radicand.body, inner as unknown as DocumentFragment);
        root.append(document.createTextNode("√"), inner);
        frag.append(root);
        index = radicand.next;
        continue;
      }

      if (command === "text" || command === "mathrm" || command === "operatorname") {
        const group = readGroup(source, index);
        const text = document.createElement("span");
        text.className = "math-text";
        text.textContent = group.body;
        frag.append(text);
        index = group.next;
        continue;
      }

      if (command === "left" || command === "right" || command === "displaystyle" || command === "limits") continue;

      const symbol = MATH_SYMBOLS[command];
      frag.append(document.createTextNode(symbol ?? command));
      continue;
    }

    if (char === "^" || char === "_") {
      const group = readGroup(source, index + 1);
      const script = document.createElement(char === "^" ? "sup" : "sub");
      mathNodes(group.body, script as unknown as DocumentFragment);
      frag.append(script);
      index = group.next;
      continue;
    }

    if (char === "{" || char === "}") {
      index += 1;
      continue;
    }

    let end = index;
    while (end < source.length && !"\\^_{}".includes(source[end] ?? "")) end += 1;
    frag.append(document.createTextNode(source.slice(index, end)));
    index = end;
  }
}

export function renderMath(tex: string, display: boolean): HTMLElement {
  const host = document.createElement(display ? "div" : "span");
  host.className = display ? "math-block" : "math-inline";
  host.title = tex;
  const body = document.createDocumentFragment();
  mathNodes(tex, body);
  host.append(body);
  return host;
}
