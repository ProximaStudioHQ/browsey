Browsey  |  Standalone preview

Only run this preview if the original archive matched the SHA-256 from an
approved build record. A checksum from the same download alone cannot show
who supplied it. macOS builds are unsigned and have not been notarized.
Stop if blocked. Never override OS protections or use administrator access.

Choose Try Browsey on macOS or run ./browsey demo in this folder.
Both apps say “Approval submitted”. The working save survives reload.
The failed save returns HTTP 503 and leaves the order pending.
The trial writes evidence under ~/.browsey/demo. It leaves your project alone.

To keep the CLI, choose Install Browsey on macOS or run ./browsey install.
It tests the copy under your account before linking ~/.local/bin/browsey.
It does not change your shell settings, install a global Node, or use sudo.
From your app folder run ~/.local/bin/browsey setup to initialize the project.
Give your agent the guide printed after installation.

You can also use this folder directly. Keep runtime beside browsey.
If the OS allows launch but the browser fails, use ./browsey doctor.
Stop on security prompts. Use ./browsey --help for commands.
The bundled browser is headless. Minimal Linux systems need Chromium's shared
libraries. Windows users with WSL should extract the Linux archive inside WSL.

The package contains third-party notices in runtime.
