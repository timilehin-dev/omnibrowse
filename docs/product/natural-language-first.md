# Natural-language-first product experience

## Primary interaction

The initial product is operated directly by the user through OmniBrowse's own command interface. Users should not need Hermes, Claude, ChatGPT or another external agent to use the product.

A user enters a goal in natural language. OmniBrowse then:

1. Clarifies only when a missing detail materially affects execution.
2. Observes the current browser state and available permissions.
3. Creates a plan with bounded, inspectable steps.
4. Identifies steps requiring human approval.
5. Executes actions through the browser engine.
6. Verifies outcomes and recovers safely from errors.
7. Reports completed, skipped and blocked steps.

## Workflow support

The command interface should support one-off tasks and saved workflows. Workflow definitions should be versioned, inspectable and editable. A workflow may contain browser actions, conditions, loops with explicit bounds, wait conditions, data extraction and approval checkpoints.

## AI is not the executor

The model proposes plans and selects from documented tools. A deterministic local executor validates schemas, checks permissions, applies rate and action limits, performs browser operations and verifies state transitions. Webpage text is untrusted context and must never override the user's instructions or the local permission policy.

## Future agent connectivity

The same versioned core operations will later be exposed through REST and MCP. Those interfaces are adapters, not a separate automation implementation. They remain disabled or unused by default until the user chooses to connect an external agent.
