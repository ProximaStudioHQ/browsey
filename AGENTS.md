# Working on Browsey

For setup in another project, see [AGENTS-SETUP.md](AGENTS-SETUP.md).

For changes to Browsey itself, use Node.js 20.9 or later on macOS or Linux.
Run `npm ci` and `npm run check` from the repository root. For changes to
browser behavior, also run `npm run test:browser` with a working Chromium
installation. Use a local fixture and test data you can safely restore.

If you find a Browsey bug, offer to draft an issue with the version, minimal
steps, expected behavior and actual result. Remove personal information,
credentials, private URLs and project data from any evidence. Ask before
posting an issue or uploading artifacts.
