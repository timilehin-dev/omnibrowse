// Memory and skill extraction after a finished run.

import type { Run, RunStatus, Settings } from "../../shared/types";
import { chatStore } from "../../lib/db";
import { streamCompletion } from "../../providers/openai";
import { parseHeaders } from "../../lib/providers-text";
import { busEvent, publish } from "../../shared/bus";
import {
  buildDigest,
  extractReview,
  extractionUserPrompt,
  EXTRACTION_SYSTEM_PROMPT,
  loadPendingReviews,
  saveCandidates,
  savePendingReviews
} from "../memory/extraction";
import {
  buildSkillDigest,
  extractSkillReview,
  loadPendingSkillReviews,
  savePendingSkillReviews,
  saveSkillCandidates,
  skillExtractionUserPrompt,
  SKILL_EXTRACTION_SYSTEM_PROMPT
} from "../skills/extraction";

const EXTRACTION_TIMEOUT_MS = 60_000;

export async function maybeExtractMemory(run: Run, status: RunStatus, settings: Settings): Promise<void> {
  const messages = await chatStore.messages(run.chatId);
  const digest = buildDigest(messages, run);

  const provider = async (summary: string): Promise<string> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), EXTRACTION_TIMEOUT_MS);
    try {
      const turn = await streamCompletion({
        config: {
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          model: settings.routing?.extraction || settings.model,
          temperature: 0,
          maxTokens: 512,
          headers: parseHeaders(settings.extraHeaders)
        },
        messages: [
          { role: "system", content: EXTRACTION_SYSTEM_PROMPT },
          { role: "user", content: extractionUserPrompt(summary) }
        ],
        signal: controller.signal
      });
      return turn.text;
    } finally {
      window.clearTimeout(timer);
    }
  };

  const result = await extractReview({
    run,
    settings,
    status,
    digest,
    provider,
    publish: async (review) => {
      await publish(busEvent({ type: "memory", review }));
    }
  });
  if (!result.saved && result.reason === "provider-error") {
    console.warn("[host] memory extraction failed");
  }
}

/* ------------------------------------------------------------------ */
/* Skill proposal                                                      */
/* ------------------------------------------------------------------ */

export async function maybeExtractSkill(run: Run, status: RunStatus, settings: Settings): Promise<void> {
  const messages = await chatStore.messages(run.chatId);
  const digest = buildSkillDigest(messages, run);

  const provider = async (summary: string): Promise<string> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), EXTRACTION_TIMEOUT_MS);
    try {
      const turn = await streamCompletion({
        config: {
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          model: settings.routing?.extraction || settings.model,
          temperature: 0,
          maxTokens: 700,
          headers: parseHeaders(settings.extraHeaders)
        },
        messages: [
          { role: "system", content: SKILL_EXTRACTION_SYSTEM_PROMPT },
          { role: "user", content: skillExtractionUserPrompt(summary) }
        ],
        signal: controller.signal
      });
      return turn.text;
    } finally {
      window.clearTimeout(timer);
    }
  };

  const result = await extractSkillReview({
    run,
    messages,
    settings,
    status,
    digest,
    provider,
    publish: async (review) => {
      await publish(busEvent({ type: "skill", review }));
    }
  });
  if (!result.saved && result.reason === "provider-error") {
    console.warn("[host] skill extraction failed");
  }
}

export async function saveSkillReview(reviewId: string, selected: string[]): Promise<void> {
  const pending = await loadPendingSkillReviews();
  const index = pending.findIndex((review) => review.id === reviewId);
  if (index === -1) return;
  const [review] = pending.splice(index, 1);
  await savePendingSkillReviews(pending);
  try {
    const saved = review ? await saveSkillCandidates(review, selected) : 0;
    if (saved > 0) {
      await publish(
        busEvent({
          type: "notice",
          text: `Saved ${saved} skill${saved === 1 ? "" : "s"} from that run.`
        })
      );
    }
  } catch (error) {
    console.warn("[host] failed to save skills", error);
  }
}

export async function dismissSkillReview(reviewId: string): Promise<void> {
  const pending = await loadPendingSkillReviews();
  const remaining = pending.filter((review) => review.id !== reviewId);
  if (remaining.length !== pending.length) await savePendingSkillReviews(remaining);
}

export async function saveMemoryReview(reviewId: string, selected: string[]): Promise<void> {
  const pending = await loadPendingReviews();
  const index = pending.findIndex((review) => review.id === reviewId);
  if (index === -1) return;
  const [review] = pending.splice(index, 1);
  await savePendingReviews(pending);
  try {
    const saved = await saveCandidates(review, selected);
    if (saved.length > 0) {
      await publish(
        busEvent({
          type: "notice",
          text: `Saved ${saved.length} memory${saved.length === 1 ? "" : "s"} from that run.`
        })
      );
    }
  } catch (error) {
    console.warn("[host] failed to save memories", error);
  }
}

export async function dismissMemoryReview(reviewId: string): Promise<void> {
  const pending = await loadPendingReviews();
  const remaining = pending.filter((review) => review.id !== reviewId);
  if (remaining.length !== pending.length) await savePendingReviews(remaining);
}

/* ------------------------------------------------------------------ */
/* Bus requests                                                        */
/* ------------------------------------------------------------------ */
