import { RepoReaderError } from "../runtime/errors.js";
import type {
  ControlPlaneOperation,
  ControlPlanePendingInteraction,
  ControlPlanePendingInteractions
} from "./control-plane-contracts.js";

type PendingInteractionIdentity = {
  operationId: string;
  threadId: string;
  turnId: string;
  interactionId: string;
};

export type ValidatedPendingInteraction = {
  identity: PendingInteractionIdentity;
  interactionId: string;
  interactionType: PendingInteractionType;
  status: "pending";
  terminal: false;
  prompt: string;
  availableDecisions: ControlPlanePendingInteraction["availableDecisions"];
  questions: ControlPlanePendingInteraction["questions"];
};

type PendingInteractionType = "approval" | "user_input" | "elicitation" | "permissions";

export type PendingInteractionsObservation = {
  operationId: string;
  threadId?: string;
  turnId?: string;
  interactions: ValidatedPendingInteraction[];
  ignoredUnrelatedCount: number;
};

export function pendingInteractionObservationInvalid(reason: "malformed" | "stale" | "ambiguous"): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned a pending interaction that cannot be bound to the selected run.",
    { diagnostics: { category: "pending_interaction", reason } }
  );
}

/** Bind a schema-normalized response to the selected operation before projecting any questions. */
export function validatePendingInteractions({ operation, pending }: {
  operation: ControlPlaneOperation;
  pending: ControlPlanePendingInteractions;
}): PendingInteractionsObservation {
  const { operationId } = operation;
  if (pending.returnedCount !== pending.interactions.length || pending.operationId === null) {
    throw pendingInteractionObservationInvalid("malformed");
  }
  if (pending.operationId !== operationId) throw pendingInteractionObservationInvalid("stale");
  for (const key of ["threadId", "turnId"] as const) {
    if (pending[key] === null || operation[key] === null) {
      if (pending.interactions.length) throw pendingInteractionObservationInvalid("ambiguous");
    } else if (pending[key] !== operation[key]) {
      throw pendingInteractionObservationInvalid("stale");
    }
  }

  const interactions: ValidatedPendingInteraction[] = [];
  const seen = new Set<string>();
  let ignoredUnrelatedCount = 0;
  for (const raw of pending.interactions) {
    if (raw.status !== "pending" || raw.terminal || (raw.operationId !== undefined && raw.operationId !== operationId)) {
      ignoredUnrelatedCount++;
      continue;
    }
    const { threadId, turnId, interactionId } = raw;
    if (threadId === null || turnId === null) throw pendingInteractionObservationInvalid("malformed");
    if (threadId !== pending.threadId || turnId !== pending.turnId) throw pendingInteractionObservationInvalid("stale");
    const interactionType = interactionTypeFor(raw.method, raw.kind);
    if (interactionType === undefined) throw pendingInteractionObservationInvalid("malformed");
    if (seen.has(interactionId)) throw pendingInteractionObservationInvalid("ambiguous");
    seen.add(interactionId);
    interactions.push({
      identity: { operationId, threadId, turnId, interactionId },
      interactionId,
      interactionType,
      status: "pending",
      terminal: false,
      prompt: raw.prompt,
      availableDecisions: raw.availableDecisions,
      questions: raw.questions
    });
  }
  const threadId = pending.threadId ?? operation.threadId;
  const turnId = pending.turnId ?? operation.turnId;
  return {
    operationId,
    ...(threadId === null ? {} : { threadId }),
    ...(turnId === null ? {} : { turnId }),
    interactions,
    ignoredUnrelatedCount
  };
}

export function stableInteractionKey(identity: PendingInteractionIdentity): string {
  return JSON.stringify([
    identity.operationId,
    identity.threadId,
    identity.turnId,
    identity.interactionId
  ]);
}

function interactionTypeFor(method: string, kind: string): PendingInteractionType | undefined {
  if (
    kind === "user_input"
    && (method === "user_input" || method.endsWith("/requestUserInput"))
  ) return "user_input";
  if (
    (kind === "approval" || kind === "command_approval")
    && (method === "request_approval" || method.endsWith("/requestApproval"))
  ) return "approval";
  if (
    kind === "elicitation"
    && (method === "elicitation/create" || method === "elicitation" || method.endsWith("/elicitation"))
  ) return "elicitation";
  if (
    kind === "permissions"
    && (method === "item/permissions/requestApproval" || method === "permissions/request"
      || method === "permissions" || method.endsWith("/permissions"))
  ) return "permissions";
  return undefined;
}
