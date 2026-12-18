// Reusable procedures and the review a finished run proposes.

/* ------------------------------------------------------------------ */
/* Skills                                                              */
/* ------------------------------------------------------------------ */

export type SkillParam = { name: string; description: string; required?: boolean };

export type Skill = {
  id: string;
  name: string;
  description: string;
  whenToUse: string;
  params: SkillParam[];
  body: string;
  code?: string;
  version: number;
  tags: string[];
  /** agentskills.io: only offer this skill when every listed toolset is mounted. */
  requiresToolsets?: string[];
  /** agentskills.io: hide this skill once any of these toolsets is available. */
  fallbackForToolsets?: string[];
  createdAt: number;
  updatedAt: number;
  uses: number;
  successes: number;
  sourceRunId?: string;
  sourceUrl?: string;
  confidence?: number;
  /** Text of older procedures this version replaced. */
  supersedes?: string[];
  supersededBy?: string;
};

export type SkillCandidate = {
  name: string;
  description: string;
  whenToUse: string;
  body: string;
  tags?: string[];
  confidence?: number;
  sourceUrl?: string;
  supersedes?: string[];
};

export type SkillReview = {
  id: string;
  runId: string;
  chatId: string;
  sourceUrl?: string;
  candidates: SkillCandidate[];
};
