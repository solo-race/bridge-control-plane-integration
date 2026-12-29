import { RootRegistry } from "../services/root-registry.js";
import type { CodeIntelligenceService } from "../services/code-intelligence-service.js";
import type { ServiceLogsService } from "../services/service-logs-service.js";

export type RuntimeContext = {
  registry: RootRegistry;
  codeIntelligence?: CodeIntelligenceService;
  serviceLogs?: ServiceLogsService;
};
