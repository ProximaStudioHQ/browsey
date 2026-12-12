# Standalone builds

The archive is a delivery format for the normal CLI. Keep the browser driver, screenshot handling and suite runner in their existing packages. The launcher pins a private Node and headless browser, resolves a symlink and preserves the application working directory. The installer is only available from a standalone build.

Build on the target architecture using an official Node distribution with its LICENSE and npm. Run `npm run pack:standalone`. The script uses the npm lockfile and a fresh Playwright download. It excludes unrelated files in the build checkout. Build outputs belong under `artifacts/standalone/`. The workflow exercises the [trusted skill helper](../../skills/browsey/scripts/unpack.sh) on the exact archive. It records the archive digest and commit separately in the job summary. Give agents the successful build record through a trusted channel. Never bootstrap trust from a helper or checksum inside the download. The internal build ID identifies a runtime for reuse and does not authenticate the archive.

Before sharing, run `check` with the `standalone` input enabled on a private candidate. The job checks the final archive, extracts it, installs it into an empty home and moves the download away. Linux runs the checks without networking in a Debian image with browser system libraries. Each successful job saves the archive and checksum for one day. Public distribution, license review, macOS signing and notarization remain separate decisions.

[Installation tests](../../test/cli/standalone.test.mjs) cover rollback, link ownership and repeated installs. [Smoke test](../../test/ci/standalone.sh) checks the real receipt after relocation. Run the smoke script only on a disposable copy since it moves the extracted folder.
