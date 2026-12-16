import {
  AgentInteractionQuestionSchema,
  AgentRunnerControlPlaneProjectionSchema,
  AgentTurnQuestionSchema,
  AgentRunnerRunIdSchema,
  type AgentInteractionQuestion,
  type AgentRunnerControlPlaneProjection
} from "../delegation/artifact-contracts.js";
import type { ValidatedPendingInteraction } from "./pending-interaction-observation.js";
import { RepoReaderError } from "../runtime/errors.js";

export const PROJECTION_DIAGNOSTIC_REASONS = [
  "unsupported_type",
  "invalid_identity",
  "invalid_local_turn_index",
  "invalid_timestamp",
  "secret_question",
  "missing_upstream_question_id",
  "invalid_question",
  "question_limit_exceeded",
  "option_limit_exceeded"
] as const;

export type ProjectionDiagnosticReason = typeof PROJECTION_DIAGNOSTIC_REASONS[number];

export type QuestionArtifactProjection = {
  question: AgentInteractionQuestion;
  projection: AgentRunnerControlPlaneProjection;
};

export type QuestionArtifactProjectionInput = {
  repo_id: string;
  run_id: string;
  turn_index: number;
  created_at: string;
  interaction: ValidatedPendingInteraction;
};

export function normalizePendingInteractionProjection(
  input: QuestionArtifactProjectionInput
): QuestionArtifactProjection {
  if (input.interaction.interactionType !== "user_input") {
    throw projectionError("unsupported_type");
  }
  if (!AgentRunnerRunIdSchema.safeParse(input.run_id).success) {
    throw projectionError("invalid_identity");
  }
  if (!Number.isSafeInteger(input.turn_index) || input.turn_index < 1 || input.turn_index > 32) {
    throw projectionError("invalid_local_turn_index");
  }
  if (!isBoundedTimestamp(input.created_at)) {
    throw projectionError("invalid_timestamp");
  }

  const rawQuestions = input.interaction.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0 || rawQuestions.length > 3) {
    throw projectionError(rawQuestions.length > 3 ? "question_limit_exceeded" : "invalid_question");
  }

  const questions: Array<{
    question_id: string;
    upstream_question_id: string;
    prompt: string;
    options?: string[];
  }> = [];
  const upstreamIds = new Set<string>();

  for (const [index, rawQuestion] of rawQuestions.entries()) {
    if (rawQuestion.isSecret) throw projectionError("secret_question", index);
    if (typeof rawQuestion.id !== "string" || rawQuestion.id.length === 0) {
      throw projectionError("missing_upstream_question_id", index);
    }
    if (upstreamIds.has(rawQuestion.id)) {
      throw projectionError("invalid_question", index);
    }
    upstreamIds.add(rawQuestion.id);

    if (rawQuestion.options !== undefined && rawQuestion.options.length > 8) {
      throw projectionError("option_limit_exceeded", index);
    }
    const questionId = `q-${index + 1}`;
    const candidate = {
      question_id: questionId,
      prompt: rawQuestion.question,
      ...(rawQuestion.options === undefined ? {} : { options: rawQuestion.options })
    };
    const parsed = AgentTurnQuestionSchema.safeParse(candidate);
    if (!parsed.success) throw projectionError("invalid_question", index);
    questions.push({
      ...parsed.data,
      upstream_question_id: rawQuestion.id
    });
  }

  const questionResult = AgentInteractionQuestionSchema.safeParse({
    schema_version: 1,
    repo_id: input.repo_id,
    run_id: input.run_id,
    turn_index: input.turn_index,
    questions: questions.map(({ question_id, prompt, options }) => ({
      question_id,
      prompt,
      ...(options === undefined ? {} : { options })
    })),
    created_at: input.created_at
  });
  if (!questionResult.success) throw projectionError("invalid_identity");

  const projectionResult = AgentRunnerControlPlaneProjectionSchema.safeParse({
    operation_id: input.interaction.identity.operationId,
    thread_id: input.interaction.identity.threadId,
    turn_id: input.interaction.identity.turnId,
    interaction_id: input.interaction.identity.interactionId,
    interaction_type: "user_input",
    turn_index: input.turn_index,
    created_at: input.created_at,
    questions
  });
  if (!projectionResult.success) throw projectionError("invalid_identity");
  return { question: questionResult.data, projection: projectionResult.data };
}

function projectionError(reason: ProjectionDiagnosticReason, questionIndex?: number): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned a user-input interaction that cannot be projected.",
    {
      diagnostics: {
        category: "question_projection",
        reason,
        ...(questionIndex === undefined ? {} : { question_index: questionIndex })
      }
    }
  );
}

function isBoundedTimestamp(value: string): boolean {
  if (typeof value !== "string" || value.length > 64) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp);
}
