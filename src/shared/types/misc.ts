// Site policies, artifacts and provider profiles.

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
  kind: "text" | "json" | "image" | "file";
  size: number;
  text?: string;
  /** Raw bytes for binary documents (docx/xlsx/pdf); decoded on ingestion. */
  base64?: string;
  sourceUrl?: string;
  createdAt: number;
};

export type ModelProfile = {
  id: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  toolMode: "auto" | "native" | "text";
};
