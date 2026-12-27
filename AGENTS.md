# Working on Browsey

Start with the user's goal. Only install tools or change project instructions when the user requests it.

| Goal | Starting point |
| --- | --- |
| Decide whether Browsey would help | [Evaluate first](AGENTS-SETUP.md#evaluate-first). Inspect the [recording](skills/browsey/examples/profile-save/recorded.json) without installation. Stop after the recommendation. |
| Install in an application | [Project setup](AGENTS-SETUP.md#1-install). Respect the app's existing lockfile. Setup proves browser readiness only. |
| Test a change in an application | [Browsey skill](skills/browsey/SKILL.md), [authoring](skills/browsey/references/authoring.md) and [assertions](skills/browsey/references/assertions.md). |
| Change Browsey itself | Follow the [source map](src/AGENTS.md) and the nearest directory instructions. See [the verification runner](src/verify/AGENTS.md) for verdicts and [the action](github-action/AGENTS.md) for CI. |

Use `./bin/browsey` in this checkout and `./node_modules/.bin/browsey` in an
npm consumer. Never use `npx browsey`. It can resolve an unrelated package.
Check the independent outcome, exit code and relevant suite results. Report
any unverified behavior.

## Contributing

Browsey has one home, [ProximaStudioHQ/browsey](https://github.com/ProximaStudioHQ/browsey). Send code, fixes and bug reports there.

For changes to Browsey itself, use Node.js 22.18 or later on macOS or Linux.
Keep the installed toolkit compatible with Node.js 20.9.
Run `npm ci` and `npm run check` from the repository root. For changes to
browser behavior, also run `npm run test:browser` with a working Chromium
installation. Use a local fixture and test data you can safely restore.

If you find a Browsey bug, offer to draft an issue with the version, minimal
steps, expected behavior and actual result. Remove personal information,
credentials, private URLs and project data from any evidence. Ask before
posting an issue or uploading artifacts.
