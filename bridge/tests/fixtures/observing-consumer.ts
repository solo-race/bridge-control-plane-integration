import { DelegationConsumer } from "../../src/runner/delegation-consumer.js";
import { consumePendingReply } from "../../src/runner/delegation-answers.js";
import type { DelegationRunSelectionInput, SubmittedDelegationRun } from "../../src/runner/delegation-consumer-types.js";
import { projectWaitingForUserInput, readValidatedPendingInteractions } from "../../src/runner/delegation-interactions.js";
import { observeAndMapSubmitted } from "../../src/runner/delegation-lifecycle.js";
import { observeSubmitted, withSubmittedObservation } from "../../src/runner/delegation-observation.js";
import type { PendingInteractionsObservation } from "../../src/runner/pending-interaction-observation.js";

/** Exercise individual observation phases using the consumer's real lease and operation bindings. */
export class ObservingConsumer extends DelegationConsumer {
  async observeSubmitted(input: DelegationRunSelectionInput): Promise<SubmittedDelegationRun> {
    return observeSubmitted(this.session, input);
  }

  async observeAndMapSubmitted(input: DelegationRunSelectionInput): Promise<SubmittedDelegationRun> {
    return observeAndMapSubmitted(this.session, input);
  }

  /**
   * Observe only pending interactions for the operation bound to this run.
   * Provider extensions are discarded by the validator and this method never
   * writes runner lifecycle, interaction, or control-plane state.
   */
  async observePendingInteractions(input: DelegationRunSelectionInput): Promise<PendingInteractionsObservation> {
    return withSubmittedObservation(this.session, input, "read_only", (observed, adapter) =>
      readValidatedPendingInteractions(adapter, observed.operation)
    );
  }

  async projectPendingInteractions(input: DelegationRunSelectionInput): Promise<SubmittedDelegationRun> {
    return withSubmittedObservation(this.session, input, "cache_status", (observed, adapter) =>
      projectWaitingForUserInput(this.session, observed, adapter)
    );
  }

  /**
   * Consume the immutable public reply for the currently projected question.
   * The private delivery checkpoint is written before the upstream call and
   * is only advanced after the upstream reports the exact interaction as
   * answered. No answer text is copied into runner metadata.
   */
  async consumePendingReply(
    input: DelegationRunSelectionInput,
    fallback?: SubmittedDelegationRun
  ): Promise<SubmittedDelegationRun> {
    return consumePendingReply(this.session, input, fallback);
  }
}
