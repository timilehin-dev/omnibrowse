import type { Artifact } from "../shared/types";
import { db } from "../lib/db";

/**
 * Attachments are drafts until the message is actually sent: nothing reaches
 * the artifacts store (and therefore Clippings) while a chip is still sitting
 * in the composer. If sending fails, the same rows are removed again.
 */

export async function commitAttachments(artifacts: Artifact[]): Promise<void> {
  for (const artifact of artifacts) {
    await db.put("artifacts", artifact);
  }
}

export async function discardAttachments(artifacts: Artifact[]): Promise<void> {
  for (const artifact of artifacts) {
    await db.delete("artifacts", artifact.id).catch(() => undefined);
  }
}

/** Remove a single clipping for good. */
export async function removeArtifact(id: string): Promise<void> {
  await db.delete("artifacts", id);
}
