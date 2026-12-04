# OmniBrowse agent capability registry

The planner is given a capability catalogue generated from the same source file that documents the implemented runtime tools: `apps/extension/src/ai/capabilities.ts`.

This is intentional: tool awareness must not be a separately maintained prompt that silently diverges from the executor. Each capability describes its ID, group, purpose, input shape, side-effect class and constraints.

The planner can compose browser-level operations with page-level workflow steps. Browser operations are executed by the background service worker. Page steps are validated against the typed workflow schema and current snapshot refs, then run sequentially by the workflow engine.

Adding a capability requires:
1. Define or extend its typed request/action shape.
2. Implement and validate its background/content execution path.
3. Register its purpose, input schema, side effects and safety constraints.
4. Add tests for validation and runtime behavior.
5. Update this documentation and the relevant user-facing safety explanation.

Do not register a capability that has no working executor. Do not rely on model instructions as the only security control.
