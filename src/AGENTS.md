# Working in the browser toolkit

Start with the caller. The CLI creates a provider-backed client, the client validates a public operation, and the provider translates it for its browser. Inspect the receipt before deciding whether an action is safe to repeat.

| Question | Owning code |
| --- | --- |
| What can an agent ask a browser to do? | `browsey.mjs`, `core/validation.mjs` and `core/commands.mjs` |
| Which component decides that a click achieved its result? | `actions/runner.mjs` owns typed action dispatch, observation and proof. |
| How does a project verify a frontend? | `verify/AGENTS.md` follows a suite from parsing to the final verdict. |
| Who owns the connection and cleanup? | `providers/local/AGENTS.md` and `providers/steel/adapter.mjs` |
| How is read-only data acquisition replayed? | `recipes/` owns validation, versioning and replay. The protocol guard constrains its supported interactive forms. |

Put new verification predicates and fixture policy above the browser client. A public JSON request must never select a script, a shell command, a provider connection, or a host module to execute.
