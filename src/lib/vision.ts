/**
 * Size-aware handling for a screenshot image attached to a model call.
 *
 * A screenshot arrives as a base64 data URL. A provider's image cost scales
 * with the decoded resolution, so a full-page shot can be megabytes — both a
 * large request and a large token bill. This module decides, from the data
 * URL alone (no decode needed), whether to send the image, send it at reduced
 * detail, or drop it and fall back to the text note:
 *
 *   - small images  -> send, detail "auto"
 *   - large images  -> send, detail "low" (bounds the token cost to ~one tile)
 *   - oversize      -> drop, caller substitutes a text note
 *
 * The thresholds are expressed in base64 characters (~1.33x the byte size),
 * which is all the caller has before it would have to decode.
 */

/** Above this base64 length, request low detail to bound the image's token cost. */
export const VISION_LOW_DETAIL_B64 = 350_000;
/** Above this base64 length, drop the image entirely and use the text note instead. */
export const VISION_MAX_B64 = 1_200_000;

export function visionBase64Length(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.length - comma - 1 : dataUrl.length;
}

export type VisionPlan =
  | { kind: "send"; url: string; detail: "auto" | "low" }
  | { kind: "drop"; reason: string };

/** Decide how to ship one screenshot image to a vision-capable model. */
export function planVisionImage(dataUrl: string): VisionPlan {
  const len = visionBase64Length(dataUrl);
  if (len > VISION_MAX_B64) {
    const kb = Math.round(len / 1024);
    return { kind: "drop", reason: `the image was too large to send (~${kb} KB); rely on the text snapshot instead` };
  }
  return { kind: "send", url: dataUrl, detail: len > VISION_LOW_DETAIL_B64 ? "low" : "auto" };
}

/**
 * A coarse, provider-agnostic upper bound on a screenshot's image-token cost,
 * from the encoded size alone. OpenAI bills images by decoded tiles (~85 base +
 * ~170 per 512px tile at full detail; a flat low figure for low detail), so
 * this is a ceiling to sanity-check against, not an invoice. Used only to word
 * the cost note that ships alongside an attached image.
 */
export function estimateImageTokens(b64Length: number, detail: "auto" | "low"): number {
  if (detail === "low") return 85;
  const tiles = Math.max(1, Math.ceil(Math.max(0, b64Length) / 200_000));
  return 85 + tiles * 170;
}

/**
 * The token-cost line that rides with a screenshot decision.
 *
 * - image sent:  tell the model the image it is about to see costs what, and
 *                nudge it toward the cheaper text path where that is enough.
 * - image dropped: say so explicitly so the model does not assume it can see it.
 */
export function screenshotCostNote(plan: VisionPlan, b64Length: number): string {
  if (plan.kind === "send") {
    const tokens = estimateImageTokens(b64Length, plan.detail);
    return plan.detail === "low"
      ? `It is attached at reduced detail to cap its cost (≈${tokens} image tokens).`
      : `It is attached at full detail (≈${tokens} image tokens); prefer page_snapshot or page_text for a cheaper read.`;
  }
  return `The screenshot was not attached: ${plan.reason}; it spent no image tokens.`;
}
