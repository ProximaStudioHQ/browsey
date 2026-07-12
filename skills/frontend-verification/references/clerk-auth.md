# Auth: Clerk Login-in-Suite Recipe

## The general mechanism (not Clerk-specific)

Browsey's only auth *mechanism* built into the suite schema is session
reuse. A suite's `session` field carries exactly one of:

- `{ "profile_key": "..." }` — reuse a named local browser profile; its
  cookies/storage persist across runs under that name.
- `{ "storage_state": "path/to/file.json" }` — reseed a previously captured
  storage-state JSON file at session start.

Neither field knows or cares what auth vendor sits behind the login. What
follows is a documented *recipe* — a reliable way to drive Clerk's hosted
sign-in form as ordinary suite steps ("login-in-suite") — not new schema.

## Why login-in-suite, not storage_state, for Clerk dev instances

`storage_state` reseed has been observed to be fragile against Clerk
development-instance sessions: a replayed session can be rejected by app
middleware ("infinite redirect loop" in the dev server log), and because the
session gets re-captured on every stop, one signed-out run can silently
poison an otherwise-good saved profile. Driving the real login form as suite
steps sidesteps both failure modes — slower per run, but deterministic.

## Target a Clerk DEV instance — never production

- Point the app under test at a Clerk **development** instance (publishable
  key `pk_test_...`). Dev instances default to bot protection **off**, so
  sign-in is fully automatable, hands-free.
- **Never verify against a Clerk production instance** (`pk_live_...`).
  Production sign-**up** triggers a Cloudflare Turnstile "Verify you are
  human" challenge that cannot be automated — and test mode does not waive
  it. Sign-**in** has no Turnstile, so if a production instance is
  genuinely unavoidable, sign in as a pre-existing test user rather than
  signing up. Prefer the dev-instance path whenever you control it.

## Stable CSS hooks

Clerk's sign-in form exposes the same stable selectors regardless of the
app's own styling:

| field | selector |
|---|---|
| email / identifier | `#identifier-field` |
| password | `#password-field` |
| submit button | `button.cl-formButtonPrimary` |

## Complete example suite

```json
{
  "suite": "clerk-login-and-dashboard",
  "target": "http://localhost:3000",
  "expect": ["no_console_errors"],
  "steps": [
    { "open": "http://localhost:3000" },
    {
      "run": ["find", "text", "Sign in", "click"]
    },
    { "command": ["fill", "#identifier-field", "your-test-user@example.com"] },
    { "command": ["fill", "#password-field", "YOUR_TEST_USER_PASSWORD"] },
    {
      "click": "button.cl-formButtonPrimary",
      "expect": { "url_contains": "/dashboard" }
    }
  ]
}
```

- `{ "run": ["find", "text", "Sign in", "click"] }` finds whatever control
  displays "Sign in" text and clicks it (used when that control has no
  stable selector, e.g. a nav link into the auth flow).
- Both `fill` steps **must** use the `command` argv form
  (`["fill", "<selector>", "<value>"]`). Writing
  `{ "fill": ["#identifier-field", "..."] }` instead silently drops the
  `fill` verb and runs the wrong command — see the footgun in the main
  SKILL.md.
- The final `click` step uses the plain string-sugar form (`"click":
  "<selector>"` → `["click", "<selector>"]`) since `button.cl-formButtonPrimary`
  is itself a stable selector and needs no `find`.
- Never hardcode a real password into a committed suite file; treat suite
  files carrying credentials like any other secret-bearing config.
