import { StorageDatabase } from "./storage_database.js";
import { withDiagnostics } from "./storage_diagnostics.js";
import { withHooks } from "./storage_hooks.js";
import { withOperations } from "./storage_operations.js";
import { withSearch } from "./storage_search.js";
import { withTurns } from "./storage_turns.js";
import { withWorkers } from "./storage_worker.js";
import { withWorkflows } from "./storage_workflow.js";

export { is_sqlite_busy } from "./storage_database.js";
export { SCHEMA } from "./storage_schema.js";

// Keep all domains on one connection, including transactions spanning domains.
const History = withTurns(withHooks(withSearch(StorageDatabase)));
const Scheduling = withWorkers(withOperations(withWorkflows(History)));
export class McpStorage extends withDiagnostics(Scheduling) {}
