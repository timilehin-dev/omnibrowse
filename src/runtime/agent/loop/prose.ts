/**
 * A model turn with no tool call is usually the final answer, but it is also how
 * a model announces work it is about to do ("I'll click Next now"). The loop
 * gives that announcement one continuation nudge instead of treating it as the
 * end of the run. The check is deliberately narrow: a future marker followed by
 * an action verb, not every sentence that mentions the next step.
 */

const ACTION =
  "click|open|navigate|go|scroll|type|fill|check|look|read|try|continue|proceed|move|select|submit|download|upload|search|find|gather|collect|start|begin|run|switch|wait|close|reload|inspect|verify|confirm|copy|paste|press|drag|hover|do\\s+(?:that|this|it)";
const LEAD =
  "(?:(?:now|first|then|go\\s+ahead\\s+and|try\\s+to|attempt\\s+to|need\\s+to|have\\s+to)\\s+)*";
const FUTURE_ACTION = new RegExp(
  `\\b(?:i(?:'|’)?ll|i will|i(?:'|’)?m going to|i am going to|let me|next,?\\s+i(?:'|’)?ll|now,?\\s+i(?:'|’)?ll|next,?\\s+i\\s+(?:need|have)\\s+to|now,?\\s+i\\s+(?:need|have)\\s+to)\\s+${LEAD}(?:${ACTION})\\b`,
  "i"
);

const CONTINUING = /^\s*(?:proceeding|continuing)\b/i;
/** A future marker can also introduce a settled answer ("I'll wait for you"). */
const SETTLED =
  /\b(?:wait\s+(?:for|until)\s+(?:you|your|a\s+reply|the\s+user)|go\s+with|leave\s+(?:it|that|this|the\s+tab)|stop\s+here|finish\s+here|end\s+here)\b/i;

/** True when the prose looks like a promise to act rather than a final answer. */
export function looksUnfinishedProse(text: string): boolean {
  const value = String(text ?? "").trim();
  if (!value) return true;
  if (SETTLED.test(value)) return false;
  return CONTINUING.test(value) || FUTURE_ACTION.test(value);
}
