import { type DelegationResultV3 } from "../contracts/delegation-v3.contract.js";
import {
  type ResultInspection,
  type ResultInspectionInvalidReason
} from "./result-finalizer.js";

export type ResultFinalizationDecision =
  | {
    status: "completion_eligible";
    result: DelegationResultV3;
    warnings: string[];
  }
  | {
    status: "agent_blocked";
    result: DelegationResultV3;
    warnings: string[];
  }
  | {
    status: "verification_blocked";
    reason: "missing_result" | ResultInspectionInvalidReason;
    warnings: string[];
  };

export function mapResultInspection(inspection: ResultInspection): ResultFinalizationDecision {
  if (inspection.status === "missing") {
    return {
      status: "verification_blocked",
      reason: "missing_result",
      warnings: [...inspection.warnings]
    };
  }

  if (inspection.status === "invalid") {
    return {
      status: "verification_blocked",
      reason: inspection.reason,
      warnings: [...inspection.warnings]
    };
  }

  return {
    status: inspection.result.status === "completed" ? "completion_eligible" : "agent_blocked",
    result: inspection.result,
    warnings: [...inspection.warnings]
  };
}

export const mapResultInspectionToStatus = mapResultInspection;
