# Changelog

## Unreleased

- Verification now retains up to 2,048 requests per run. Network checks wait up to two seconds by default for in-flight requests to finish. Loading-state checks keep their shorter wait.
- A typed password no longer appears in answers, logs, traces, captures or suite reports when a page repeats it in the name of a button, in its console or in another encoding. Ordinary input can be marked with `"secret": false` or `--not-secret`.
- A suite can check a page while a request is running, for example a loading state or a cancel button. A running request no longer fails a step that makes no claim about requests. The step lists it, and the run still fails unless every request has finished by the end.
- Reading one part of a page no longer lists the words of a link, button or heading twice.
- Evidence follows `BROWSEY_HOME`, large piped `inspect --json` output is no longer cut short, and commands work when Browsey is reached through a linked folder.
- Added project setup with a real browser check, a profile-save evaluation and a standalone trial.
- Added a GitHub Actions check for consumer projects and isolated simultaneous screenshot captures.

- Frontend suites now observe HTTP and console activity before initial navigation and across typed actions. Lost coverage prevents a passing result.
- Added DOM, layout, accessibility, timing, request and PNG assertions, named project checks, compact diagnostics and runnable approval and cancellation examples.
- Added local screenshot locations, last observed session URLs, targeted pointer presses and viewport resizing. Guarded Recipe sessions check redirect hops.

## 1.8.0 (2026-08-18)


### Features

* ship truthful progressive page maps and issue hardening (#77) (b4de82c)

## 1.7.0 (2026-08-11)


### Features

* add proved read-only click recipes (#73) (0909e22)

## 1.6.0 (2026-08-10)


### Features

* add protocol-read-only interactive recipes (#68) (719769b)

## 1.5.1 (2026-08-10)


### Bug Fixes

* stabilize browser outcome truthfulness (#66) (c6a5483)

## 1.5.0 (2026-07-31)


### Features

* add parameterized recipe replay (#50) (f7a305e)

## 1.4.0 (2026-07-30)


### Features

* add project bootstrap and root discovery (#43) (effbd3c)

## 1.3.2 (2026-07-30)


### Bug Fixes

* harden cold-start browser and consumer setup (#41) (9c6dc26)

## 1.3.1 (2026-07-29)


### Bug Fixes

* **docs:** synchronize public release pins (#37) (ec62dfb)

## 1.3.0 (2026-07-29)


### Features

* add caller-configured session leases (#32) (be569eb)


### Bug Fixes

* pass repository to release check dispatch (#36) (b23ea41)
