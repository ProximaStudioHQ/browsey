# Example Suites

Both examples below are schema-valid against `src/verify/suite.mjs` and use
only step/assertion forms confirmed in the codebase (`test/verify/suite.test.mjs`,
`src/cli/inspect.mjs`). Auth login examples (Clerk, Supabase) live separately
in [auth.md](auth.md).

## 1. Anonymous smoke check

Open a page, confirm the URL landed correctly, wait for it to settle, confirm
expected text rendered, and assert the run stayed clean.

```json
{
  "suite": "dashboard-renders",
  "target": "http://localhost:3000/dashboard",
  "expect": [
    "no_console_errors",
    { "no_failed_requests": { "ignore": "/analytics" } }
  ],
  "steps": [
    {
      "open": "http://localhost:3000/dashboard",
      "expect": { "url_contains": "/dashboard" }
    },
    {
      "wait": "1000",
      "expect": { "text_visible": "Recent Activity" }
    }
  ]
}
```

Notes:
- `"wait": "1000"` normalizes to the argv `["wait", "1000"]` — a duration in
  milliseconds. Keep any single wait well under agent-browser's ~30s daemon
  ceiling (see Footguns in the main SKILL.md).
- The suite-level `expect` runs as a whole-suite check after all steps
  complete, in addition to each step's own `expect`.

## 2. Interactive form check (session reuse + fill + find/click)

Fill a form field via the `command` argv form (never the `{ "fill": [...] }`
sugar — see Footguns), submit by matching visible text, and confirm both the
navigation and the resulting page state.

```json
{
  "suite": "create-project-form",
  "target": "http://localhost:3000/projects/new",
  "session": { "profile_key": "dev-user" },
  "steps": [
    { "open": "http://localhost:3000/projects/new" },
    { "command": ["fill", "#project-name", "My Test Project"] },
    {
      "run": ["find", "text", "Create Project", "click"],
      "expect": { "url_contains": "/projects/" }
    },
    {
      "wait": "500",
      "expect": [
        { "text_visible": "My Test Project" },
        "no_console_errors"
      ]
    }
  ]
}
```

Notes:
- `session: { profile_key: "dev-user" }` reuses a named local browser
  profile (its cookies/storage persist across runs) instead of driving a
  login flow every time — appropriate once you have a working signed-in
  profile for the app.
- `{ "run": ["find", "text", "Create Project", "click"] }` is the confirmed
  pattern for "find a control by its visible text, then click it" when the
  control has no stable selector.
- A step's `expect` can be a single assertion or an array of them; mixing a
  bare string (zero-arg kind) with an object-form assertion in the same array
  is valid, as shown in the last step.
