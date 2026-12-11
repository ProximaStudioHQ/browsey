# Local Chromium and shared Steel transport

`adapter.mjs` starts an Agent Browser session, applies the requested browser options, executes commands and confirms close. Steel supplies remote acquisition, release and CDP routing to the same command adapter. Only provider code handles the connection endpoint.

Verification attaches its in-process instrumentation on a blank target before the first application request. Keep the attachment ahead of navigation and storage reseeding. The verification observer owns its connection until teardown. Exploratory command receipts retain their existing command-scoped observations. A typed action suppresses raw command output while the independent verification listener keeps collecting redacted facts.

The Recipe protocol guard enforces an active network policy. Changing a suite assertion must never broaden that policy or the public command vocabulary. For redirects, test the destination's request counter. For targeted pointer presses, `pointer.mjs` reads a CSS center through a fixed private probe. Only two bounded integers can enter the move command. Test the actual pointer event and the resulting application state.
