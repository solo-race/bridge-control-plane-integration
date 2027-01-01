import { command_delivery, type CommandDelivery } from "./command_delivery.js";
import { canonical_json, isObject, json_loads_dict, new_id, now_iso, parse_iso, type Payload } from "./common.js";
import { invalid_argument, pending_interaction_not_found, pending_interaction_unavailable } from "./errors.js";
import { worker_event } from "./logging_utils.js";
import { PENDING_INTERACTION_TERMINAL_STATUSES, TURN_ACTIVE_STATUSES, TURN_COMPLETION_OBSERVED_STATUSES } from "./statuses.js";
import type { McpStorage } from "./storage.js";
import { is_sqlite_busy } from "./storage_database.js";
import type { CommandArgs } from "./worker_service.js";

export const COMMAND_APPROVAL_METHOD = "item/commandExecution/requestApproval";
export const FILE_APPROVAL_METHOD = "item/fileChange/requestApproval";
export const PERMISSIONS_APPROVAL_METHOD = "item/permissions/requestApproval";
export const TOOL_USER_INPUT_METHOD = "item/tool/requestUserInput";
export const LEGACY_TOOL_USER_INPUT_METHOD = "tool/requestUserInput";
export const MCP_ELICITATION_METHOD = "mcpServer/elicitation/request";
const SUPPORTED_INTERACTION_METHODS = new Set([
  COMMAND_APPROVAL_METHOD, FILE_APPROVAL_METHOD, PERMISSIONS_APPROVAL_METHOD,
  TOOL_USER_INPUT_METHOD, LEGACY_TOOL_USER_INPUT_METHOD, MCP_ELICITATION_METHOD,
]);
const APPROVAL_DECISIONS = ["accept", "acceptForSession", "cancel", "decline"];
const ELICITATION_ACTIONS = ["accept", "cancel", "decline"];
const SECRET_KEY = /secret|password|token|api[_-]?key|authorization|bearer/i;

export const is_supported_interaction_method = (method: string) => SUPPORTED_INTERACTION_METHODS.has(method);
const optional_str = (value: unknown) => value == null || value === "" ? null : String(value);
const json_object = (value: unknown) => isObject(value) ? value : json_loads_dict(value);

interface InteractionOptions {
  app_server_request_id: unknown;
  method: string;
  params: Payload;
  process_generation: number;
  timeout_seconds: number;
  send_response?: (response: Payload, redacted: Payload, reserve: () => void, delivery?: CommandDelivery) => Promise<void>;
}

interface LiveInteraction extends InteractionOptions {
  future: PromiseWithResolvers<Payload>;
  sending?: boolean;
}

interface SentResponse {
  generation: number;
  requestId: unknown;
  threadId: string | null;
  turnId: string | null;
  changes: Parameters<McpStorage["update_pending_interaction"]>[1];
  reported?: boolean;
}

// A row is evidence, not authority to answer a request. Routing also requires
// the original in-process resolver and the matching app-server generation.
export class PendingInteractionManager {
  private readonly live = new Map<string, LiveInteraction>();
  private readonly sent = new Map<string, SentResponse>();
  constructor(readonly storage: McpStorage) {
    for (const row of storage.deferred_interaction_receipts()) {
      this.sent.set(row.interaction_id, { ...JSON.parse(row.payload_json), reported: true });
    }
  }

  create(options: InteractionOptions): Payload {
    const { app_server_request_id, method, params, process_generation, timeout_seconds } = options;
    if (!is_supported_interaction_method(method)) throw invalid_argument("Unsupported app-server interaction method", { method });
    const interaction_id = new_id("int_");
    const now = Date.now();
    const row = {
      interaction_id, app_server_request_id: String(app_server_request_id), method,
      thread_id: optional_str(params.threadId), turn_id: optional_str(params.turnId), item_id: optional_str(params.itemId),
      status: "pending", params_json: JSON.stringify(params), response_json: null,
      created_at: now_iso(now), expires_at: now_iso(now + Math.max(1, Math.trunc(timeout_seconds)) * 1000),
      resolved_at: null, process_generation, auto_resolved: 0, recommended_action: recommended_action_for_status("pending"),
      risk_summary_json: JSON.stringify(risk_summary_for_method(method, params)),
      answer_schema_json: JSON.stringify(answer_schema_for_method(method, params)), response_redacted: 0, last_error: null,
    };
    this.storage.transaction(() => {
      this.storage.upsert_pending_interaction(row);
      this.storage.record_pending_interaction_event(interaction_id, {
        event_type: "created", status: "pending", created_at: row.created_at, details: {
          method, kind: interaction_kind(method), threadId: row.thread_id,
          turnId: row.turn_id, itemId: row.item_id, expiresAt: row.expires_at,
        },
      });
    });
    const future = Promise.withResolvers<Payload>();
    // A process can exit between creating an approval and attaching the waiter.
    void future.promise.catch(() => {});
    this.live.set(interaction_id, { ...options, future });
    return interaction_row_to_tool(row);
  }

  async wait_for_response(interaction_id: string, { timeout_seconds }: { timeout_seconds: number }): Promise<Payload> {
    const live = this.live.get(interaction_id);
    if (!live) throw pending_interaction_unavailable("Pending interaction is not live.", { interaction_id });
    const timer = setTimeout(() => {
      if (live.sending) return;
      try {
        const response = default_response_for_method(live.method, live.params);
        void Promise.resolve(this.deliver(interaction_id, live, response, true)).catch(error => {
          // After reservation the send, not the receipt write, owns the waiter.
          if (!live.sending) live.future.reject(error);
        });
      } catch (error) {
        live.future.reject(error);
      }
    }, Math.max(1, Math.trunc(timeout_seconds)) * 1000);
    try {
      return await live.future.promise;
    } finally {
      clearTimeout(timer);
      this.live.delete(interaction_id);
    }
  }

  answer(interaction_id: string, args: CommandArgs, { current_process_generation }: { current_process_generation: number }): Payload | Promise<Payload> {
    const row = this.storage.get_pending_interaction(interaction_id);
    if (!row) throw pending_interaction_not_found(interaction_id);
    if (row.status !== "pending") throw pending_interaction_unavailable(
      "Pending interaction is no longer answerable.", { interaction_id, status: row.status },
    );
    const live = this.live.get(interaction_id);
    if (live?.sending) throw pending_interaction_unavailable("An answer is already in flight.", { interaction_id });
    if (row.process_generation != null && row.process_generation !== current_process_generation) {
      throw pending_interaction_unavailable("Pending interaction belongs to a previous app-server generation.", {
        interaction_id, process_generation: row.process_generation, current_process_generation,
      });
    }
    if (!live || live.process_generation !== current_process_generation) {
      throw pending_interaction_unavailable("Pending interaction is not live in this MCP process.", { interaction_id });
    }
    const expires = parse_iso(row.expires_at);
    if (expires != null && expires <= Date.now()) {
      const reason = "Pending interaction expired before the MCP client answered.";
      // A late answer must not suppress the live server's timeout response.
      if (!live.send_response) this.storage.update_pending_interaction(interaction_id, {
        status: "expired", resolved_at: now_iso(), auto_resolved: false, last_error: reason,
        event_type: "expired", event_details: { reason: "answer_after_expiry" },
      });
      throw pending_interaction_unavailable(reason, { interaction_id, status: "expired" });
    }
    const { method, params } = live;
    const response = build_response_for_answer(method, params, args);
    return this.deliver(interaction_id, live, response, false, args[command_delivery]);
  }

  private deliver(interaction_id: string, live: LiveInteraction, response: Payload, automatic: boolean, delivery?: CommandDelivery) {
    const { method, params, process_generation, send_response } = live;
    const redacted = redact_response_for_storage(method, params, response);
    const responseRedacted = was_redacted(response, redacted);
    const pending = () => {
      const row = this.storage.get_pending_interaction(interaction_id);
      if (!row || row.status !== "pending" || row.process_generation !== process_generation)
        throw pending_interaction_unavailable("Pending interaction is no longer answerable.", { interaction_id });
      return row;
    };
    const status = automatic ? "auto_declined" : "answered";
    const changes = {
      status, resolved_at: now_iso(), response: redacted, auto_resolved: automatic, response_redacted: responseRedacted,
      last_error: automatic ? "The MCP client did not answer before approval timeout." : null, event_type: status,
      event_details: automatic ? { reason: "approval_timeout", autoResolved: true } : { method, kind: interaction_kind(method) },
    };
    const record = () => {
      pending();
      this.storage.update_pending_interaction(interaction_id, changes);
      return { ok: true, answered: true, interaction: interaction_row_to_tool(this.storage.get_pending_interaction(interaction_id)!),
        response: redacted, responseRedacted };
    };
    // An in-process waiter is itself the destination. Real app-server
    // requests instead resolve only after their original pipe accepted bytes.
    if (!send_response) {
      delivery?.check();
      const result = this.storage.transaction(record);
      live.future.resolve(response);
      return result;
    }
    let reserved = false;
    const reserve = () => {
      const check = () => {
        const row = pending();
        if (this.live.get(interaction_id) !== live || live.sending || (!automatic && (parse_iso(row.expires_at) ?? 0) <= Date.now()))
          throw pending_interaction_unavailable("Interaction already answered or expired.", { interaction_id });
        if (row.turn_id) {
          const turn = this.storage.get_tracked_turn(row.turn_id);
          if (!turn || turn.process_generation !== process_generation || (row.thread_id && turn.thread_id !== row.thread_id)
            || !TURN_ACTIVE_STATUSES.has(turn.status) || turn.completed_at)
            throw pending_interaction_unavailable("The interaction turn is no longer active.", { interaction_id, reason: "turn_unavailable" });
        }
        delivery?.before_send();
      };
      // The timeout response has no command claim to update. Recheck the
      // original live resolver and turn synchronously without taking a WAL
      // write lock; the handoff evidence below has its own receipt budget.
      if (automatic) check();
      else this.storage.transaction(check);
      reserved = live.sending = true;
    };
    return send_response(response, redacted, reserve, delivery).then(async () => {
      // The pipe accepted the response. A failed SQL receipt must not undo
      // that handoff or enable another send. Retain only its redacted row.
      changes.resolved_at = now_iso();
      this.sent.set(interaction_id, {
        generation: process_generation, requestId: live.app_server_request_id,
        threadId: optional_str(params.threadId), turnId: optional_str(params.turnId), changes,
      });
      try {
        const result = await this.storage.persist_receipt(record);
        this.sent.delete(interaction_id);
        return result;
      } catch (error) {
        if (!is_sqlite_busy(error)) this.receipt_failed(interaction_id, error);
        throw error;
      } finally {
        live.future.resolve(response);
      }
    }, error => {
      // A rejected pre-write reservation leaves the question open. Once
      // writing began, never allow a second response or a timeout decline.
      if (reserved) live.future.reject(error);
      throw error;
    });
  }

  // The handoff is definitive even if the row or its terminal event was
  // rejected. Journal the redacted change separately, never the RPC frame.
  private receipt_failed(interaction_id: string, error: unknown): void {
    const sent = this.sent.get(interaction_id);
    if (!sent) return;
    this.storage.isolated_transaction(() => {
      const row = this.storage.get_pending_interaction(interaction_id);
      if (row?.status === "pending" && matches_handoff(row, sent)) {
        this.storage.upsert_status_snapshot({
          snapshot_key: "interaction_receipt:" + interaction_id, snapshot_type: "interaction_receipt",
          payload: sent, created_at: sent.changes.resolved_at!,
        });
      }
    });
    if (sent.reported) return;
    sent.reported = true;
    worker_event("interaction_receipt_failed", {
      interaction_id, sqlite_code: isObject(error) && Number.isInteger(error.errcode) ? error.errcode : null,
    });
  }

  // The owner monitor, a matching event or disconnect can finish the local
  // write after contention. A competing terminal state always takes precedence.
  flush_responses(matches?: (sent: SentResponse) => boolean): Payload[] {
    const resolved: Payload[] = [];
    for (const [id, sent] of this.sent) {
      if (this.live.has(id) || (matches && !matches(sent))) continue;
      const result = this.storage.isolated_transaction(() => {
        const row = this.storage.get_pending_interaction(id);
        if (!row || (row.status !== "pending" && row.status !== "receipt_pending") || !matches_handoff(row, sent)) return false;
        this.storage.update_pending_interaction(id, sent.changes);
        if (row.status === "receipt_pending") this.storage.clear_interaction_receipt(id);
        return !sent.turnId || this.storage.get_tracked_turn(sent.turnId)?.process_generation === sent.generation;
      });
      if (!result.ok) {
        if (is_sqlite_busy(result.error)) throw result.error;
        this.receipt_failed(id, result.error);
        continue;
      }
      if (result.value) resolved.push({ threadId: sent.threadId, turnId: sent.turnId });
      // A containing event transaction may yet roll back.
      if (result.committed) this.sent.delete(id);
    }
    return resolved;
  }

  expire_settled_turn(turn_id: string): void {
    if (!(this.live.size || this.sent.size) || !turn_id) return;
    const turn = this.storage.get_tracked_turn(turn_id);
    if (!turn || !TURN_COMPLETION_OBSERVED_STATUSES.has(turn.status)) return;
    this.flush_responses(sent => sent.generation === turn.process_generation && sent.turnId === turn_id
      && (!sent.threadId || sent.threadId === turn.thread_id));
    for (const [interaction_id, live] of this.live) {
      if (live.sending || live.process_generation !== turn.process_generation || live.params.turnId !== turn_id
        || (live.params.threadId && live.params.threadId !== turn.thread_id)) continue;
      this.expire(interaction_id, live, "turn_terminal");
    }
  }

  // serverRequest/resolved means the request was answered *or cleared*.
  // Without a local handoff it cannot confirm a particular answer.
  server_resolved(params: Payload, generation: number, persist = true): Payload | undefined {
    if (!params.threadId || params.requestId == null) return;
    if (persist) {
      const [sent] = this.flush_responses(row => row.generation === generation && row.threadId === params.threadId
        && row.requestId === params.requestId);
      if (sent) return sent;
    }
    for (const [interaction_id, live] of this.live) {
      if (live.sending || live.process_generation !== generation || live.params.threadId !== params.threadId
        || live.app_server_request_id !== params.requestId) continue;
      if (persist) this.expire(interaction_id, live, "server_request_resolved");
      else live.future.reject(pending_interaction_unavailable("Server request was cleared.", { interaction_id }));
      return live.params;
    }
  }

  private expire(interaction_id: string, live: LiveInteraction, reason: string): void {
    this.expire_pending(interaction_id, live.process_generation, reason);
    live.future.reject(pending_interaction_unavailable(reason, { interaction_id }));
  }

  expire_pending(interaction_id: string, generation: number, reason: string): void {
    const current = this.storage.get_pending_interaction(interaction_id);
    if (current?.status === "pending" && current.process_generation === generation) {
      this.storage.update_pending_interaction(interaction_id, {
        status: "expired", resolved_at: now_iso(), last_error: reason, event_type: "expired", event_details: { reason },
      });
    }
  }

  list_interactions(options: Parameters<McpStorage["list_pending_interactions"]>[0] = {}): Payload[] {
    return this.storage.list_pending_interactions(options).map(interaction_row_to_tool);
  }

  orphan_live({ process_generation, reason }: { process_generation: number | null; reason: string }): void {
    for (const [interaction_id, live] of this.live) {
      if (process_generation != null && live.process_generation !== process_generation) continue;
      if (!this.sent.has(interaction_id)) live.future.reject(new Error(reason));
      this.live.delete(interaction_id);
    }
    this.flush_responses(sent => process_generation == null || sent.generation === process_generation);
    this.storage.mark_pending_interactions_orphaned({ process_generation, reason, resolved_at: now_iso() });
  }
}

function matches_handoff(row: Payload, sent: SentResponse): boolean {
  return row.process_generation === sent.generation && row.app_server_request_id === String(sent.requestId)
    && row.thread_id === sent.threadId && row.turn_id === sent.turnId;
}

function interaction_kind(method: string): string {
  switch (method) {
    case COMMAND_APPROVAL_METHOD:
    case FILE_APPROVAL_METHOD: return "approval";
    case PERMISSIONS_APPROVAL_METHOD: return "permissions";
    case TOOL_USER_INPUT_METHOD:
    case LEGACY_TOOL_USER_INPUT_METHOD: return "user_input";
    case MCP_ELICITATION_METHOD: return "elicitation";
    default: return "unknown";
  }
}

function decision_available(available: unknown[], decision: string) {
  return available.some(item => item === decision || (isObject(item) && (Object.hasOwn(item, decision) || item.decision === decision)));
}

function validate_decision_payload(available: unknown, payload: Payload) {
  const keys = Object.keys(payload);
  if (!keys.length) throw invalid_argument("decision_payload must not be empty");
  if (!Array.isArray(available) || !available.length || keys.some(k => decision_available(available, k))) return;
  throw invalid_argument("Decision payload is not available for this approval request.", {
    decision_payload: payload, available_decisions: available,
  });
}

function question_ids(questions: unknown): string[] {
  return Array.isArray(questions) ? questions.filter(q => isObject(q) && q.id).map(q => String(q.id)) : [];
}

export function build_response_for_answer(method: string, params: Payload, args: Payload): Payload {
  if (isObject(args.raw_response)) return args.raw_response;
  switch (interaction_kind(method)) {
    case "approval": {
      const available = params.availableDecisions;
      const payload = args.decision_payload ?? args.decision;
      if (isObject(payload)) {
        validate_decision_payload(available, payload);
        return { decision: payload };
      }
      const decision = String(args.decision || "").trim();
      if (!APPROVAL_DECISIONS.includes(decision)) {
        throw invalid_argument("Unsupported approval decision.", { decision, allowed: APPROVAL_DECISIONS });
      }
      if (Array.isArray(available) && available.length && !decision_available(available, decision)) {
        throw invalid_argument("Decision is not available for this approval request.", { decision, available_decisions: available });
      }
      return { decision };
    }
    case "permissions": {
      const permissions = args.permissions ?? {};
      if (!isObject(permissions)) throw invalid_argument("permissions must be an object");
      const scope = String(args.scope || "turn");
      if (!["turn", "session"].includes(scope)) throw invalid_argument("scope must be turn or session", { scope });
      const response: Payload = { permissions, scope };
      if ("strict_auto_review" in args) response.strictAutoReview = !!args.strict_auto_review;
      if ("strictAutoReview" in args) response.strictAutoReview = !!args.strictAutoReview;
      return response;
    }
    case "user_input": {
      const { answers } = args;
      if (!isObject(answers)) throw invalid_argument("answers must be an object mapping question ids to answers");
      const allowed = new Set(question_ids(params.questions));
      const unknown = Object.keys(answers).filter(id => !allowed.has(id)).sort();
      if (allowed.size && unknown.length) throw invalid_argument("answers contains unknown question ids", {
        unknown_question_ids: unknown, allowed_question_ids: [...allowed].sort(),
      });
      return { answers: Object.fromEntries(Object.entries(answers).map(([key, value]) => [
        key, { answers: Array.isArray(value) ? value.map(String) : value == null ? [] : [String(value)] },
      ])) };
    }
    case "elicitation": {
      const action = String(args.action || "").trim();
      if (!ELICITATION_ACTIONS.includes(action)) {
        throw invalid_argument("Unsupported elicitation action.", { action, allowed: ELICITATION_ACTIONS });
      }
      const content = args.content ?? null;
      if (content != null && !isObject(content)) throw invalid_argument("content must be an object or null");
      return { action, content, _meta: args._meta ?? null };
    }
    default: throw invalid_argument("Unsupported interaction method", { method });
  }
}

// Worker commands are durable. Only a live resolver can receive secrets; do
// not silently replace an answer with "[redacted]" and send it to Codex.
export function response_for_worker(row: Payload, args: Payload): Payload {
  const params = json_object(row.params_json);
  const userInput = interaction_kind(row.method) === "user_input";
  if ((userInput && questions_for_tool(params.questions).some(q => q.isSecret))
    || was_redacted(args, redact_sensitive_payload(args) as Payload)) {
    throw invalid_argument("Sensitive answers cannot be sent through the durable worker queue. Answer in the owning process instead.");
  }
  if (userInput && !question_ids(params.questions).length) {
    throw invalid_argument("Cannot verify the questions for this interaction.");
  }
  // Rebuild even an explicit wire response from the method's recognized
  // fields. The persisted command must not contain unrelated caller data.
  const raw = args.raw_response;
  if (!isObject(raw)) return build_response_for_answer(row.method, params, args);
  const input: Payload = { ...raw, raw_response: null };
  if (userInput && isObject(raw.answers)) {
    input.answers = Object.fromEntries(Object.entries(raw.answers).map(([id, value]) => {
      if (!isObject(value) || !Array.isArray(value.answers)) throw invalid_argument("Expected an array of answers for each question.");
      return [id, value.answers];
    }));
  }
  return build_response_for_answer(row.method, params, input);
}

export function default_response_for_method(method: string, params: Payload): Payload {
  switch (interaction_kind(method)) {
    case "approval": {
      const available = params.availableDecisions;
      const cancel = Array.isArray(available) && !decision_available(available, "decline") && decision_available(available, "cancel");
      return { decision: cancel ? "cancel" : "decline" };
    }
    case "permissions": return { permissions: {}, scope: "turn" };
    case "user_input": return { answers: Object.fromEntries(question_ids(params.questions).map(id => [id, { answers: [] }])) };
    case "elicitation": return { action: "decline", content: null, _meta: null };
    default: return {};
  }
}

function prompt_for(method: string, params: Payload): string | null {
  const { reason, command } = params;
  switch (method) {
    case COMMAND_APPROVAL_METHOD:
      return reason && command ? reason + ": " + command : String(reason || command || "Approve command execution?");
    case FILE_APPROVAL_METHOD: return String(reason || params.grantRoot || "Approve file changes?");
    case PERMISSIONS_APPROVAL_METHOD: return String(reason || "Approve requested permissions?");
    case TOOL_USER_INPUT_METHOD:
    case LEGACY_TOOL_USER_INPUT_METHOD:
      return questions_for_tool(params.questions).map(q => q.question).filter(Boolean).join("\n") || "Codex requested user input.";
    case MCP_ELICITATION_METHOD: return String(params.message || "Codex requested MCP elicitation input.");
    default: return null;
  }
}

export function interaction_row_to_tool(row: Payload): Payload {
  const params = json_object(row.params_json);
  const response = json_object(row.response_json);
  const method = String(row.method || "");
  const status = String(row.status || "");
  // An elapsed deadline rules out a manual answer, not proof that the
  // default response was delivered (its receipt may still be pending).
  const overdue = status === "pending" && (parse_iso(row.expires_at) ?? Infinity) <= Date.now();
  const risk = json_object(row.risk_summary_json);
  const schema = json_object(row.answer_schema_json);
  return {
    interaction_id: row.interaction_id, interactionId: row.interaction_id, method, kind: interaction_kind(method),
    thread_id: row.thread_id ?? null, threadId: row.thread_id ?? null,
    turn_id: row.turn_id ?? null, turnId: row.turn_id ?? null, item_id: row.item_id ?? null, itemId: row.item_id ?? null,
    status, terminal: PENDING_INTERACTION_TERMINAL_STATUSES.has(status), prompt: prompt_for(method, params),
    availableDecisions: redact_sensitive_payload(params.availableDecisions ?? null), questions: questions_for_tool(params.questions),
    answerSchema: Object.keys(schema).length ? schema : answer_schema_for_method(method, params),
    ...(overdue && { answerWindowExpired: true }),
    recommendedAction: overdue ? "inspect_diagnostics" : (status === "pending" && row.recommended_action) || recommended_action_for_status(status),
    riskSummary: Object.keys(risk).length ? risk : risk_summary_for_method(method, params),
    expires_at: row.expires_at ?? null, expiresAt: row.expires_at ?? null,
    created_at: row.created_at ?? null, createdAt: row.created_at ?? null,
    resolved_at: row.resolved_at ?? null, resolvedAt: row.resolved_at ?? null,
    processGeneration: row.process_generation ?? null, autoResolved: !!row.auto_resolved,
    responseRedacted: !!row.response_redacted, lastError: row.last_error ?? null,
    params: redact_sensitive_payload(params), ...(Object.keys(response).length && { response }),
  };
}

function recommended_action_for_status(status: string): string {
  if (status === "pending") return "answer_pending_interaction";
  return ["receipt_pending", "expired", "failed", "orphaned_after_app_server_exit"].includes(status) ? "inspect_diagnostics" : "none";
}

function risk_summary_for_method(method: string, params: Payload): Payload {
  if (method === COMMAND_APPROVAL_METHOD) {
    const command = String(params.command || "");
    const destructive = /remove-item|del | rmdir| rm |format |git reset --hard/i.test(command);
    const chars = Array.from(command);
    return {
      level: destructive ? "high" : "medium", category: "command_execution",
      summary: "Codex requests permission to run a command.",
      commandPreview: chars.length > 500 ? chars.slice(0, 497).join("").trimEnd() + "..." : command || null,
    };
  }
  if (method === FILE_APPROVAL_METHOD) return {
    level: "medium", category: "file_change", summary: "Codex requests permission to change files.",
    grantRoot: optional_str(params.grantRoot),
  };
  if (method === PERMISSIONS_APPROVAL_METHOD) return {
    level: "high", category: "permissions", summary: "Codex requests broader permissions.", scope: optional_str(params.scope),
  };
  if (interaction_kind(method) === "user_input") {
    const questions = questions_for_tool(params.questions);
    return {
      level: "low", category: "user_input", summary: "Codex asks " + questions.length + " question(s).",
      secretQuestionCount: questions.filter(q => q.isSecret).length,
    };
  }
  if (method === MCP_ELICITATION_METHOD) {
    return { level: "low", category: "elicitation", summary: "Codex requests MCP elicitation input." };
  }
  return { level: "medium", category: "unknown", summary: "Codex requests MCP client input." };
}

function answer_schema_for_method(method: string, params: Payload): Payload {
  switch (interaction_kind(method)) {
    case "approval": return {
      type: "approval_decision", required: ["decision"], rawResponseAllowed: true,
      decisions: Array.isArray(params.availableDecisions) ? redact_sensitive_payload(params.availableDecisions) : [],
    };
    case "permissions": return { type: "permissions", required: ["permissions"], scope: ["turn", "session"], rawResponseAllowed: true };
    case "user_input": return {
      type: "question_answers", required: ["answers"], questions: questions_for_tool(params.questions), rawResponseAllowed: true,
    };
    case "elicitation": return { type: "elicitation", required: ["action"], actions: ELICITATION_ACTIONS, rawResponseAllowed: true };
    default: return { type: "unknown", required: [], rawResponseAllowed: true };
  }
}

// Bridge expects string choices even when Codex offers labelled objects.
function option_for_tool(option: unknown): string {
  if (isObject(option)) {
    const text = [option.label, option.description].filter(value => typeof value === "string" && value).join(" — ");
    if (text) return text;
  }
  return typeof option === "object" && option !== null ? JSON.stringify(redact_sensitive_payload(option)) : String(option);
}

function questions_for_tool(questions: unknown): Payload[] {
  if (!Array.isArray(questions)) return [];
  return questions.filter(isObject).map(question => ({
    id: optional_str(question.id), question: optional_str(question.question), isSecret: !!(question.isSecret || question.is_secret),
    ...(question.type != null && { type: String(question.type) }),
    ...(Array.isArray(question.options) && { options: question.options.map(option_for_tool) }),
  }));
}

function redact_sensitive_payload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact_sensitive_payload);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, SECRET_KEY.test(key) ? "[redacted]" : redact_sensitive_payload(item),
  ]));
}

function redact_response_for_storage(method: string, params: Payload, response: Payload): Payload {
  const redacted = redact_sensitive_payload(response) as Payload;
  if (interaction_kind(method) === "user_input") {
    const questions = questions_for_tool(params.questions);
    if (questions.some(q => q.isSecret)) {
      // raw_response may include other unclassified fields. Only retain
      // declared answers, and never the contents of secret questions.
      const answers = isObject(redacted.answers) ? redacted.answers : {};
      return { answers: Object.fromEntries(questions.filter(q => q.id && Object.hasOwn(answers, q.id))
        .map(q => [q.id, q.isSecret ? { answers: ["[redacted]"] } : answers[q.id]])) };
    }
  }
  return redacted;
}

function was_redacted(original: Payload, redacted: Payload) {
  return canonical_json(original) !== canonical_json(redacted);
}
