# Linux delegation and session continuity

The operator confirmed delegation on Linux. [Ubuntu service commands](../SETUP.md#ubuntu-short-local-service-commands)
manage the worker and runner independently.

New tasks start named threads by default. An explicit `resume_from_run_id`
continues a completed run's thread in the same repository, with a new operation,
scope, baseline and review. An invalid source fails instead of starting a new
thread. Restart recovery, by contrast, resumes the existing operation.
