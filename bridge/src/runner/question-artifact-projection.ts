import {
  AgentInteractionQuestionSchema,
  AgentRunnerControlPlaneProjectionSchema,
  type AgentInteractionQuestion,
  type AgentRunnerControlPlaneProjection
} from "../delegation/artifact-contracts.js";
import type { ValidatedPendingInteraction } from "./pending-interaction-observation.js";
import { RepoReaderError } from "../runtime/errors.js";

type ProjectionDiagnosticReason =
  | "unsupported_type"
  | "invalid_identity"
  | "invalid_local_turn_index"
  | "invalid_timestamp"
  | "secret_question"
  | "missing_upstream_question_id"
  | "invalid_question"
  | "question_limit_exceeded"
  | "option_limit_exceeded";

type QuestionArtifactProjection = {
  question: AgentInteractionQuestion;
  projection: AgentRunnerControlPlaneProjection;
};

type QuestionArtifactProjectionInput = {
  repo_id: string;
  run_id: string;
  turn_index: number;
  created_at: string;
  interaction: ValidatedPendingInteraction;
};

const QuestionRunIdentity = AgentInteractionQuestionSchema.pick({ repo_id: true, run_id: true });

export function normalizePendingInteractionProjection(
  input: QuestionArtifactProjectionInput
): QuestionArtifactProjection {
  if (input.interaction.interactionType !== "user_input") {
    throw projectionError("unsupported_type");
  }
  const identity = QuestionRunIdentity.safeParse({ repo_id: input.repo_id, run_id: input.run_id });
  if (!identity.success) throw projectionError("invalid_identity");

  const questions = input.interaction.questions.map(({ id, isSecret, question, options }, index) => {
    if (isSecret) throw projectionError("secret_question", index);
    if (id === null) throw projectionError("missing_upstream_question_id", index);
    return {
      question_id: `q-${index + 1}`,
      upstream_question_id: id,
      prompt: question,
      ...(options === undefined ? {} : { options })
    };
  });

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
  if (!projectionResult.success) {
    const issue = projectionResult.error.issues[0]!;
    const [field, index, item] = issue.path;
    if (field === "turn_index") throw projectionError("invalid_local_turn_index");
    if (field === "created_at") throw projectionError("invalid_timestamp");
    if (field !== "questions") throw projectionError("invalid_identity");
    if (issue.code === "too_big" && index === undefined) throw projectionError("question_limit_exceeded");
    const tooManyOptions = item === "options" && issue.code === "too_big" && issue.origin === "array";
    throw projectionError(tooManyOptions ? "option_limit_exceeded" : "invalid_question",
      typeof index === "number" ? index : undefined);
  }
  const projection = projectionResult.data;
  return {
    projection,
    question: {
      schema_version: 1,
      ...identity.data,
      turn_index: projection.turn_index,
      created_at: projection.created_at,
      questions: publicQuestions(projection.questions)
    }
  };
}

// Never expose the control-plane question id in a public artifact.
export function publicQuestions(questions: AgentRunnerControlPlaneProjection["questions"]) {
  return questions.map(({ question_id, prompt, options }) => ({
    question_id,
    prompt,
    ...(options === undefined ? {} : { options })
  }));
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
