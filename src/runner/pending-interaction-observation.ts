import type {
  ControlPlaneOperation,
  ControlPlanePendingInteraction,
  ControlPlanePendingInteractions
} from "./control-plane-contracts.js";

export const PENDING_INTERACTION_DISPOSITIONS = [
  "valid",
  "unrelated",
  "stale",
  "malformed",
  "ambiguous"
] as const;

export type PendingInteractionDisposition = typeof PENDING_INTERACTION_DISPOSITIONS[number];
export type PendingInteractionRejectionReason = Exclude<PendingInteractionDisposition, "valid">;

export type PendingInteractionIdentity = {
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

export type PendingInteractionType = "approval" | "user_input" | "elicitation" | "permissions";

export type PendingInteractionRejection = {
  index: number | null;
  disposition: PendingInteractionRejectionReason;
};

export type PendingInteractionsValidation = {
  operationId: string | undefined;
  threadId: string | undefined;
  turnId: string | undefined;
  valid: ValidatedPendingInteraction[];
  rejections: PendingInteractionRejection[];
};

type IdentityLike = {
  operationId?: unknown;
  operation_id?: unknown;
  threadId?: unknown;
  thread_id?: unknown;
  turnId?: unknown;
  turn_id?: unknown;
};

type PendingInteractionLike = ControlPlanePendingInteraction & IdentityLike & {
  interactionId?: unknown;
  method?: unknown;
  kind?: unknown;
  status?: unknown;
  terminal?: unknown;
  prompt?: unknown;
  availableDecisions?: unknown;
  questions?: unknown;
};

type PendingInteractionsLike = ControlPlanePendingInteractions & IdentityLike & {
  interactions?: unknown;
  returnedCount?: unknown;
};

type OperationLike = ControlPlaneOperation & IdentityLike;

/**
 * Validate a pending-interaction response against the operation that was
 * already bound to the selected Delegation run. This function is pure: it
 * does not read or write runner artifacts and it never includes provider
 * extension fields in a valid result.
 */
export function validatePendingInteractions(input: {
  operation: ControlPlaneOperation;
  pending: ControlPlanePendingInteractions;
}): PendingInteractionsValidation {
  const operation = input.operation as OperationLike;
  const pending = input.pending as PendingInteractionsLike;
  const operationId = readStringIdentity(operation, "operationId", "operation_id");
  const operationThread = readStringIdentity(operation, "threadId", "thread_id");
  const operationTurn = readStringIdentity(operation, "turnId", "turn_id");
  const pendingOperationId = readStringIdentity(pending, "operationId", "operation_id");
  const pendingThread = readStringIdentity(pending, "threadId", "thread_id");
  const pendingTurn = readStringIdentity(pending, "turnId", "turn_id");
  const rejections: PendingInteractionRejection[] = [];
  const interactions = Array.isArray(pending.interactions) ? pending.interactions as PendingInteractionLike[] : undefined;

  if (interactions === undefined || !Number.isSafeInteger(pending.returnedCount) || pending.returnedCount !== interactions.length) {
    rejections.push({ index: null, disposition: "malformed" });
  }
  if (operationId === undefined || pendingOperationId === undefined) {
    rejections.push({ index: null, disposition: "malformed" });
  } else if (pendingOperationId !== operationId) {
    rejections.push({ index: null, disposition: "stale" });
  }

  const hasInteractions = (interactions?.length ?? 0) > 0;
  if (hasInteractions) {
    if (operationThread === undefined || pendingThread === undefined) {
      rejections.push({ index: null, disposition: "ambiguous" });
    } else if (pendingThread !== operationThread) {
      rejections.push({ index: null, disposition: "stale" });
    }
    if (operationTurn === undefined || pendingTurn === undefined) {
      rejections.push({ index: null, disposition: "ambiguous" });
    } else if (pendingTurn !== operationTurn) {
      rejections.push({ index: null, disposition: "stale" });
    }
  } else if (
    (pendingThread !== undefined && operationThread !== undefined && pendingThread !== operationThread)
    || (pendingTurn !== undefined && operationTurn !== undefined && pendingTurn !== operationTurn)
  ) {
    rejections.push({ index: null, disposition: "stale" });
  }

  const validByKey = new Map<string, { index: number; interaction: ValidatedPendingInteraction }>();
  const ambiguousKeys = new Set<string>();
  for (const [index, raw] of (interactions ?? []).entries()) {
    const candidate = validateInteraction(raw, {
      operationId,
      threadId: pendingThread,
      turnId: pendingTurn,
      operationThread,
      operationTurn
    });
    if (candidate.disposition !== "valid") {
      rejections.push({ index, disposition: candidate.disposition });
      continue;
    }
    if (candidate.interaction === undefined) {
      rejections.push({ index, disposition: "malformed" });
      continue;
    }
    const key = stableInteractionKey(candidate.interaction.identity);
    if (ambiguousKeys.has(key)) {
      rejections.push({ index, disposition: "ambiguous" });
      continue;
    }
    const previous = validByKey.get(key);
    if (previous !== undefined) {
      validByKey.delete(key);
      ambiguousKeys.add(key);
      rejections.push({ index: previous.index, disposition: "ambiguous" });
      rejections.push({ index, disposition: "ambiguous" });
      continue;
    }
    validByKey.set(key, { index, interaction: candidate.interaction });
  }

  const hasBlockingRejection = rejections.some(({ disposition }) => disposition !== "unrelated");
  const valid = hasBlockingRejection
    ? []
    : [...validByKey.values()].sort((left, right) => left.index - right.index).map(({ interaction }) => interaction);
  return {
    operationId,
    threadId: pendingThread ?? operationThread,
    turnId: pendingTurn ?? operationTurn,
    valid,
    rejections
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

function validateInteraction(
  raw: PendingInteractionLike,
  expected: {
    operationId: string | undefined;
    threadId: string | undefined;
    turnId: string | undefined;
    operationThread: string | undefined;
    operationTurn: string | undefined;
  }
): { disposition: PendingInteractionDisposition; interaction?: ValidatedPendingInteraction } {
  if (raw.status !== "pending" || raw.terminal !== false) return { disposition: "unrelated" };

  const operationId = readStringIdentity(raw, "operationId", "operation_id");
  if (operationId !== undefined && operationId !== expected.operationId) return { disposition: "unrelated" };
  const threadId = readStringIdentity(raw, "threadId", "thread_id");
  const turnId = readStringIdentity(raw, "turnId", "turn_id");
  if (
    threadId === undefined
    || turnId === undefined
    || expected.threadId === undefined
    || expected.turnId === undefined
  ) {
    return { disposition: "malformed" };
  }
  if (threadId !== expected.threadId || turnId !== expected.turnId) return { disposition: "stale" };
  if (
    (expected.operationThread !== undefined && threadId !== expected.operationThread)
    || (expected.operationTurn !== undefined && turnId !== expected.operationTurn)
  ) {
    return { disposition: "stale" };
  }

  if (
    typeof raw.interactionId !== "string"
    || raw.interactionId.length === 0
    || typeof raw.method !== "string"
    || raw.method.length === 0
    || typeof raw.kind !== "string"
    || raw.kind.length === 0
    || typeof raw.prompt !== "string"
    || !Array.isArray(raw.questions)
    || !Array.isArray(raw.availableDecisions)
  ) {
    return { disposition: "malformed" };
  }
  const interactionType = interactionTypeFor(raw.method, raw.kind);
  if (interactionType === undefined) return { disposition: "malformed" };
  if (expected.operationId === undefined) return { disposition: "ambiguous" };

  const identity: PendingInteractionIdentity = {
    operationId: expected.operationId,
    threadId,
    turnId,
    interactionId: raw.interactionId
  };
  return {
    disposition: "valid",
    interaction: {
      identity,
      interactionId: raw.interactionId,
      interactionType,
      status: "pending",
      terminal: false,
      prompt: raw.prompt,
      availableDecisions: raw.availableDecisions as ControlPlanePendingInteraction["availableDecisions"],
      questions: raw.questions as ControlPlanePendingInteraction["questions"]
    }
  };
}

function interactionTypeFor(method: string, kind: string): PendingInteractionType | undefined {
  if (
    kind === "user_input"
    && (method === "item/tool/requestUserInput" || method === "user_input" || method.endsWith("/requestUserInput"))
  ) return "user_input";
  if (
    (kind === "approval" || kind === "command_approval")
    && (
      method === "item/commandExecution/requestApproval"
      || method === "item/fileChange/requestApproval"
      || method === "request_approval"
      || method.endsWith("/requestApproval")
    )
  ) return "approval";
  if (
    kind === "elicitation"
    && (method === "elicitation/create" || method === "elicitation" || method.endsWith("/elicitation"))
  ) return "elicitation";
  if (
    kind === "permissions"
    && (method === "permissions/request" || method === "permissions" || method.endsWith("/permissions"))
  ) return "permissions";
  return undefined;
}

function readStringIdentity(value: IdentityLike, camel: string, snake: string): string | undefined {
  const camelValue = value[camel as keyof IdentityLike];
  const snakeValue = value[snake as keyof IdentityLike];
  if (camelValue !== undefined && camelValue !== null && typeof camelValue !== "string") return undefined;
  if (snakeValue !== undefined && snakeValue !== null && typeof snakeValue !== "string") return undefined;
  if (camelValue !== undefined && snakeValue !== undefined && camelValue !== snakeValue) return undefined;
  const result = camelValue ?? snakeValue;
  return typeof result === "string" && result.length > 0 ? result : undefined;
}
