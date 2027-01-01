import { readOnlyAnnotations } from "../annotations.js";
import { decisionMemoryHandler, failureDiagnoseHandler, gitAheadBehindHandler, semanticReviewHandler, serviceLogsHandler, taskInventoryHandler } from "../handlers/diagnostics-and-discovery.js";
import { defineTool } from "../tool-definition.js";

export const diagnosticAndDiscoveryTools = [
  defineTool({ name: "repo_failure_diagnose", title: "Diagnose repository failure evidence", package: "diagnostics_and_discovery", tier: "specialist", annotations: readOnlyAnnotations, handler: failureDiagnoseHandler }),
  defineTool({ name: "repo_service_logs", title: "Read service logs", package: "diagnostics_and_discovery", tier: "specialist", preserveInputSchema: true, annotations: readOnlyAnnotations, handler: serviceLogsHandler }),
  defineTool({ name: "repo_semantic_review", title: "Review semantic change risks", package: "diagnostics_and_discovery", tier: "specialist", annotations: readOnlyAnnotations, handler: semanticReviewHandler }),
  defineTool({ name: "repo_git_ahead_behind", title: "Compare local and cached remote branches", package: "diagnostics_and_discovery", tier: "specialist", preserveInputSchema: true, annotations: readOnlyAnnotations, handler: gitAheadBehindHandler }),
  defineTool({ name: "repo_task_inventory", title: "Inventory repository tasks", package: "diagnostics_and_discovery", tier: "specialist", annotations: readOnlyAnnotations, handler: taskInventoryHandler }),
  defineTool({ name: "repo_decision_memory", title: "Extract decision memory", package: "diagnostics_and_discovery", tier: "specialist", annotations: readOnlyAnnotations, handler: decisionMemoryHandler })
];
