import { type Payload, sha256 } from "./common.js";
import type { TranscriptMessage, TranscriptSummary } from "./models.js";
import { extract_proposed_plan, plan_hash_for_text } from "./plan_quality.js";
import { keep_settled_turn } from "./session_result.js";
import type { McpStorage } from "./storage.js";
import { parse_transcript } from "./transcripts.js";

export function import_transcript_to_tracking(storage: McpStorage, path: string, { archived = false } = {}): Payload {
  return import_transcript_summary_to_tracking(storage, parse_transcript(path, { archived }));
}

export function import_transcript_summary_to_tracking(storage: McpStorage, summary: TranscriptSummary): Payload {
  const { thread_id, transcript_path } = summary;
  const counts = { turnsImported: 0, messagesImported: 0, plansImported: 0 };
  if (!thread_id) return { imported: false, reason: "missing_thread_id", ...counts };

  const byTurn = new Map<string, TranscriptMessage[]>();
  for (const message of summary.messages) {
    if (!message.turn_id || message.thread_id !== thread_id || !["user", "assistant", "system"].includes(message.role)) continue;
    const messages = byTurn.get(message.turn_id) ?? [];
    messages.push(message);
    byTurn.set(message.turn_id, messages);
  }

  for (const [turn_id, turn] of Object.entries(summary.turns)) {
    if (turn.thread_id !== thread_id) continue;
    // Check terminal state inside the write transaction: an arriving runtime
    // failure must not be overwritten by a concurrent transcript refresh.
    storage.transaction(() => {
      const tracked = storage.get_tracked_turn(turn_id);
      if ((tracked && tracked.thread_id !== thread_id) || keep_settled_turn(tracked, turn.status)) return;
      const messages = byTurn.get(turn_id) ?? [];
      const assistants = messages.filter(message => message.role === "assistant" && message.text?.trim());
      const last = assistants.at(-1)?.text ?? null;
      storage.upsert_tracked_turn({
        turn_id, thread_id, chat_id: thread_id, project_id: null, project_path: summary.project_path,
        status: turn.status || "unknown", started_at: turn.started_at, completed_at: turn.completed_at,
        updated_at: turn.completed_at || summary.updated_at || turn.started_at,
        first_message_at: messages.length ? messages[0].created_at : turn.started_at,
        final_message: turn.status === "completed" ? last : null, last_assistant_message: last,
        result_source: last ? "assistant" : turn.result_source, last_error: null, source: "transcript",
        last_event_seq: turn.source_line_end || turn.source_line_start || 0, clear_last_error: true,
      });
      counts.turnsImported++;

      for (const [index, message] of messages.entries()) {
        const sequence = index + 1;
        if (storage.record_tracked_turn_message({
          event_hash: message_event_hash(transcript_path, message, sequence),
          turn_id, thread_id, role: message.role, text: message.text || "", created_at: message.created_at,
          sequence, event_type: "transcript/" + (message.metadata.payload_type || message.role),
          payload_json: JSON.stringify({
            source: "transcript_import", messageId: message.message_id,
            sourceLineStart: message.source_line_start, sourceLineEnd: message.source_line_end,
          }),
        })) counts.messagesImported++;
      }
      for (const message of assistants) {
        if (!extract_proposed_plan(message.text)) continue;
        const text = message.text!.trim();
        const created_at = message.created_at || turn.completed_at || summary.updated_at;
        storage.upsert_tracked_plan_item({
          item_id: `${turn_id}:transcript-proposed-plan:${plan_hash_for_text(text) || "unknown"}`,
          turn_id, thread_id, status: "completed", text, created_at, updated_at: created_at,
          completed_at: turn.completed_at || message.created_at || summary.updated_at,
          sequence: message.source_line_start || 0,
          payload_json: JSON.stringify({ source: "transcript_import", transcriptPath: transcript_path, messageId: message.message_id }),
        });
        counts.plansImported++;
      }
    });
  }
  return { imported: true, threadId: thread_id, ...counts, parseErrors: summary.parse_errors, source: "transcript" };
}

export function message_event_hash(path: string, message: TranscriptMessage, sequence: number): string {
  return sha256([path, message.message_id, message.turn_id, message.role, message.created_at, sequence,
    Array.from(message.text || "").slice(0, 200).join("")].join("|"));
}
