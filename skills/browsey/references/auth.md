# Auth: Session Reuse Under a Key

## The mechanism (provider-agnostic)

Browsey's only auth *mechanism* in code is **session reuse under a key**. A
suite's `session` field carries exactly one of:

- `{ "profile_key": "..." }` — reuse a named local browser profile; its
  cookies/localStorage persist across runs under that name.
- `{ "storage_state": "path/to/file.json" }` — reseed a previously captured
  storage-state JSON file (Playwright's format: cookies + localStorage +
  origins) at session start.

This is vendor-agnostic by construction: Browsey does not know or care
whether Clerk, Supabase, Auth0, or a hand-rolled JWT sits behind the login.
Both fields are opaque bags of cookies/localStorage as far as the suite
runner is concerned.

## What varies per provider

Only **how you obtain one valid authenticated session** differs per stack.
Three patterns, all valid — pick whichever fits the provider in front of
you:

1. **Login-in-suite** — drive the real login UI as ordinary suite steps
   (fill email, fill password, click submit). Works for any form-based
   login, regardless of what issues the session afterward. Discover the
   selectors ONCE, put them in the suite prologue, and every future run
   replays them for free.
2. **Capture-and-reseed** — log in once (by hand, or by running a
   login-in-suite once), capture the resulting `storage_state`, and save it
   under a `profile_key`. Suites then reuse it via `session: { profile_key }`
   instead of logging in every run. Faster (skips the login UI entirely);
   the captured session can expire like any real session, so re-capture
   when it does.
3. **Programmatic mint-and-inject** (best for token-based systems) —
   generate a valid session/token for a test user via the provider's admin
   API or a small script, and inject it directly into a `storage_state`
   file, bypassing the UI entirely. Point the suite at that file via
   `session: { storage_state: "path/to/file.json" }`.

## The principle

Auth is a **solve-it-once-then-it's-a-repeatable-script** problem. An agent
— sometimes after one round of interaction with a human to get a test
credential or a dev-instance URL — works out the login path ONCE and
compiles it into a reusable artifact: either a suite prologue (login-in-suite)
or a stored session (capture-and-reseed / mint-and-inject). Every
verification run after that reuses the artifact for free, with zero further
login cost.

Browsey deliberately does **not** ship an integration per auth provider. It
gives you the mechanism (`storage_state` / `profile_key`), these three
patterns, and leaves "how do I log into *this* stack" to be worked out once
per project — the same "discovery compiles to a script" model the rest of
Browsey follows.

## Worked example: Clerk (login-in-suite)

Clerk is a good fit for login-in-suite: its hosted sign-in form exposes
stable CSS hooks regardless of the app's own styling, and (on a dev
instance) sign-in has no bot-protection challenge to defeat.

**Target a Clerk DEV instance — never production.**

- Point the app under test at a Clerk **development** instance (publishable
  key `pk_test_...`). Dev instances default to bot protection **off**, so
  sign-in is fully automatable, hands-free.
- **Never verify against a Clerk production instance** (`pk_live_...`).
  Production sign-**up** triggers a Cloudflare Turnstile "Verify you are
  human" challenge that cannot be automated — and test mode does not waive
  it. Sign-**in** has no Turnstile, so if a production instance is
  genuinely unavoidable, sign in as a pre-existing test user rather than
  signing up. Prefer the dev-instance path whenever you control it.

**Stable CSS hooks:**

| field | selector |
|---|---|
| email / identifier | `#identifier-field` |
| password | `#password-field` |
| submit button | `button.cl-formButtonPrimary` |

**Complete example suite:**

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
    { "command": ["fill", "#identifier-field", "${CLERK_TEST_EMAIL}"] },
    { "command": ["fill", "#password-field", "${CLERK_TEST_PASSWORD}"] },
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
- **Never hardcode a real credential into a committed suite file.** Reference
  it via `${VAR}` (e.g. `${CLERK_TEST_EMAIL}`, `${CLERK_TEST_PASSWORD}`
  above) and provide the value through the environment instead — this is
  what makes the suite CI-ready: put the value in your CI secret store,
  export it as an env var for the job, and the suite references it by name.
  A `${VAR}` left unset is a parse error (exit 2) naming the missing
  variable, so a forgotten secret fails the run loudly instead of executing
  with a blank credential. Locally, export the same variables in your shell
  (or an untracked `.env` you load yourself) before running `browsey
  verify`.

## Worked example: Supabase (mint-and-inject)

Supabase illustrates how the same two patterns look for a JWT-based stack —
this is "here's how the principle applies to a different provider," not a
shipped Browsey integration.

Supabase stores its session as a JWT in a `localStorage` key shaped like
`sb-<project-ref>-auth-token`. That gives you both options:

- **(a) Login-in-suite** — same as any form login: fill the email/password
  fields of your app's own sign-in form and submit, as ordinary suite
  steps. No Supabase-specific knowledge required beyond your own form's
  selectors.
- **(b) Mint-and-inject** — generate a session for a test user via the
  Supabase admin API (or a small script using the service-role key), and
  write the resulting JWT into a `storage_state` file's `localStorage`
  under `sb-<project-ref>-auth-token`, e.g.:

  > The **service-role key is high-privilege** (it bypasses row-level
  > security — full database access). Keep it in your environment/local
  > config exactly as you already do for your backend; run the mint script
  > locally with it. Only the resulting **test-user session** goes into the
  > `storage_state` file — the service-role key itself must never land in a
  > suite, a `storage_state` file, or the repo.

  ```json
  {
    "cookies": [],
    "origins": [
      {
        "origin": "http://localhost:3000",
        "localStorage": [
          {
            "name": "sb-abcxyz-auth-token",
            "value": "{\"access_token\":\"...\",\"refresh_token\":\"...\",\"...\":\"...\"}"
          }
        ]
      }
    ]
  }
  ```

  Then point the suite at it — no UI interaction needed at all:

  ```json
  { "session": { "storage_state": "path/to/supabase-session.json" } }
  ```

Pick (a) when you don't yet have (or don't want to script) admin-API
access; pick (b) once you do — it skips the UI on every run, the same way
capture-and-reseed does for any other provider.

## Handling the sensitive bits

None of this asks you to do anything beyond normal secret hygiene — but be
deliberate about three things so nothing becomes hidden debt:

- **Use a test user on a dev/test instance, never production.** The whole
  approach assumes a throwaway account with no real data. That keeps every
  credential and session below in the "sandbox" blast radius.
- **A `storage_state` / profile file is a live bearer token.** It holds real
  session cookies/JWTs — anyone with the file can act as that user until it
  expires. Keep these files out of the repo (`.gitignore` them). Captured
  profiles already live outside your project at `~/.browsey/profiles/` by
  default; only a `storage_state` path you choose could land in-repo, so
  point it somewhere gitignored.
- **Admin/service keys stay in the environment.** If you script
  mint-and-inject, the admin key is read from your env (as it already is for
  your backend) and never written into a suite, a `storage_state`, or the
  repo. Only the minted test-user session travels into the artifact.

Two things Browsey does for you: it stores captured sessions outside your
repo by default, and it **redacts session values (cookies, storage, connect
URLs) from its trace/evidence logs**, so tokens don't leak into output you
might paste or share. Redaction is a safety net, not a licence to point it
at production with real secrets.
