import { optional_string, type Payload } from "./common.js";
import type { McpStorage } from "./storage.js";
import { has_turn_receipt } from "./storage_operations.js";

// Never accept these hooks from JSON or put them into the queued request.
export const command_delivery = Symbol("worker_command_delivery");
export interface CommandDelivery {
  readonly signal?: AbortSignal;
  check(): void;
  before_send(): void;
  mark(stage: "sent" | "acknowledged" | "rejected"): void;
}

// The binding is made by the enqueueing service from the authorized rows,
// independently of public tool arguments. An operation queued before its
// first turn may acquire its own receipt, never one from a later attempt.
export function command_binding(operation: Payload | null, turn: Payload | null) {
  return {
    generation: turn?.process_generation ?? operation?.app_server_generation ?? null,
    ...(operation ? { attempt: operation.attempt_count, queued: operation.status === "queued" } : {}),
  };
}

export type CommandTargetLookup = Pick<McpStorage, "get_operation" | "get_tracked_turn" | "get_pending_interaction">;

export function command_target_changed(storage: CommandTargetLookup, request: Payload): boolean {
  const { binding, arguments: args } = request;
  if (request.toolName === "codex_answer_pending_interaction") {
    const interaction = storage.get_pending_interaction(args.interaction_id);
    return !!interaction && binding?.generation !== interaction.process_generation;
  }
  if (request.toolName !== "codex_interrupt_turn") return false;
  const operationId = optional_string(args.operation_id);
  const operation = operationId ? storage.get_operation(operationId) : null;
  if (operationId && !operation) return true;
  if (operation && operation.attempt_count !== binding?.attempt
      && !(binding?.queued && operation.attempt_count === binding.attempt + 1)) return true;
  const turnId = optional_string(args.turn_id) || (operation && has_turn_receipt(operation) && operation.turn_id);
  const turn = turnId && storage.get_tracked_turn(turnId);
  if (binding?.generation != null) {
    return (turn ? turn.process_generation : operation?.app_server_generation) !== binding.generation;
  }
  // A direct ID that didn't exist at enqueue time must not gain authority
  // when an app-server later creates a turn with that ID.
  return (!operation || !!args.turn_id) && !!turn && turn.process_generation != null;
}
