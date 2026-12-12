Browsey  |  Standalone preview

Choose Try Browsey on macOS or run ./browsey demo in this folder.
The sample app says “Approval submitted” even when the save fails. Browsey
checks the browser request, the result on screen and what survives reload.
The trial writes evidence under ~/.browsey/demo. It leaves your project alone.

To keep the CLI, choose Install Browsey on macOS or run ./browsey install.
It tests the copy under your account before linking ~/.local/bin/browsey.
It does not change your shell settings, install a global Node, or use sudo.
From your app folder run ~/.local/bin/browsey setup to initialize the project.
Give your agent the guide printed after installation.

You can also use this folder directly. Keep runtime beside browsey.
Use ./browsey doctor for launch problems and ./browsey --help for commands.
The bundled browser is headless. Minimal Linux systems need Chromium's shared
libraries. Windows users with WSL should extract the Linux archive inside WSL.

This is a private preview. Check the supplied checksum before extraction.
macOS builds have not gone through signing and notarization. Leave OS
security controls enabled. The package contains third-party notices in runtime.
