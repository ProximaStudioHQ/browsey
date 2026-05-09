# Frontend Project Adapter Contract

A frontend project adopts the current verification adapter by committing
non-secret config and, if desired, thin wrapper scripts.

This is not the generic Browsey provider/plugin contract. For the broader core
architecture, read `../ARCHITECTURE_NORTH_STAR.md`.

## Required Repo Files

```text
.browsey/frontend.config
```

Common fields:

```sh
PROJECT_ID=my-project
APP_KIND=next
FRONTEND_PORT=43110
FRONTEND_READY_URL=http://127.0.0.1:43110
FRONTEND_COMMAND='"$BROWSEY_STACK_ROOT/scripts/start-next-frontend.sh" --project-root "$BROWSEY_PROJECT_ROOT"'
AUTH_PROVIDER=none
SIGNED_IN_READY_SELECTOR='main'
```

Optional backend config:

```text
.browsey/backend.config
```

Common fields:

```sh
BACKEND_COMMAND=./run_backend.sh
BACKEND_PORT=8000
BACKEND_READY_URL=http://127.0.0.1:8000/health
```

Optional Next.js config:

```text
.browsey/next-frontend.config
```

Use this when the generic Next launcher needs project-specific directory,
install, clean, or dev command details.

## Machine-Local Secrets

Secrets do not live in project repos or worktrees.

```text
~/.browsey/projects/<project-id>/<provider>.local.env
```

Example for Clerk:

```sh
E2E_CLERK_USER_EMAIL=...
E2E_CLERK_USER_PASSWORD=...
```

## Thin Wrappers

Projects may expose wrappers for agents that expect repo-local commands:

```sh
./scripts/verify-browser.sh open --signed-in --url /
./scripts/agent-browser.sh click 'button "Save"'
```

Those wrappers should only forward to installed `browsey`.
