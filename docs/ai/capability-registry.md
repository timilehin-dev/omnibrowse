# OmniBrowse agent capability registry

The planner receives a capability catalogue generated from `apps/extension/src/ai/capabilities.ts` on every planning request. It includes the purpose, input shape, effects, constraints and live availability of optional downloads and the user-selected workspace.

Runtime-managed capabilities are also described: durable checkpoints, approval gates, cancellation and recovery. These are enforced by the extension and must never be emitted as model-authored browser actions.

Current planner-callable capabilities include:
- Browser tabs and navigation.
- Semantic page snapshots and DOM interactions.
- Extraction and bounded workflow execution.
- Visible screenshot capture for vision-capable models.
- Recent Chrome download inspection and user-requested downloads.
- Bounded network resource timing inspection.
- User-selected local workspace file listing, reading, writing, directory creation and deletion.
- Dynamic capability discovery for external agents through the native REST/MCP bridge.

A capability is registered only after an executor and validation path exist. Adding one requires:
1. Define its typed request/action shape.
2. Implement and validate its background/content execution path.
3. Register its purpose, input schema, side effects and safety constraints.
4. Add tests for validation and risk classification.
5. Update the user-facing permission and safety explanation.

The registry is guidance for planning, not the security boundary. Runtime validators and permission checks remain authoritative.
