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
