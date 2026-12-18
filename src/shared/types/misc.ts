// Site policies, artifacts and provider profiles.

import type { ToolArtifactKind } from "./core";

/* ------------------------------------------------------------------ */
/* Policy, artifacts, providers                                        */
/* ------------------------------------------------------------------ */

export type SitePolicy = {
  host: string;
  policy: "allow" | "ask" | "block";
  notes?: string;
  updatedAt: number;
};

export type Artifact = {
  id: string;
  runId?: string;
  name: string;
  mime: string;
  kind: ToolArtifactKind;
  size: number;
  text?: string;
  /** Raw bytes for binary documents (docx/xlsx/pdf); decoded on ingestion. */
  base64?: string;
  sourceUrl?: string;
  createdAt: number;
  /**
   * Tool-result artifact produced by the runtime. Hidden from Clippings and
   * from exports; the agent reads it back with `artifact_read`.
   */
  internal?: boolean;
};
