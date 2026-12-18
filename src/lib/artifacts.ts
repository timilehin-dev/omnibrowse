// Artifact visibility rules shared by the panel, exports and tools.

import type { Artifact } from "../shared/types";

/**
 * Internal artifacts are tool results the runtime moved out of the transcript.
 * They exist for `artifact_read`, not for the user's Clippings list, and must
 * never be exported or imported.
 */
export function isInternalArtifact(artifact: Artifact): boolean {
  return artifact.internal === true;
}

/** Artifacts the user created or received: attachments and downloads. */
export function userArtifacts(artifacts: Artifact[]): Artifact[] {
  return artifacts.filter((artifact) => !isInternalArtifact(artifact));
}
