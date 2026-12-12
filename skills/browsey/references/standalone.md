# Try Browsey or install it for your account

Choose the build for the computer that executes the task. For example, a phone controlling a Linux cloud workspace needs the Linux build. Run `uname -sm` there if unsure.

| Host | Archive | First run |
| --- | --- | --- |
| Apple silicon Mac | `browsey-macos-arm64.zip` | Open **Try Browsey.command** |
| Intel Mac | `browsey-macos-x64.zip` | Open **Try Browsey.command** |
| Linux x86_64 | `browsey-linux-x64.tar.gz` | Run `./browsey demo` |
| Linux aarch64 | `browsey-linux-arm64.tar.gz` | Run `./browsey demo` |

These are private previews. Verify the archive against the checksum from a trusted source before extraction. In the download folder use `shasum -a 256 -c browsey-macos-arm64.zip.sha256` on Mac or `sha256sum -c browsey-linux-x64.tar.gz.sha256` on Linux, substituting the correct filename. Extract into a new directory. Keep the whole Browsey folder together. The macOS preview is unsigned and has not been notarized. Keep OS protections enabled if launch is blocked.

## Give the agent the folder and this prompt

```text
Try Browsey in the extracted folder. Leave my project and shell settings alone.
Run ./browsey demo --json. Require exit 0, ok true, the same suite hash,
a working 200 and a rejected 503, and confirmed cleanup in both cases.
Inspect the rejected screenshot. Explain why the same confirmation could
hide a lost change. Tell me where the evidence is. Stop before installation.
```

## Use it in a project

From the extracted folder run `./browsey install` or open **Install Browsey.command** on macOS. The installer checks its own copy with the sample. On success, the download can be removed. Run the following from your chosen app root.

```sh
~/.local/bin/browsey setup --json
```

Exit 0 and `ok: true` mean setup succeeded. Read `guide` from the JSON and continue from step 2. Run your own suites with `~/.local/bin/browsey verify verify/ --brief --require-outcome`. Keep project dependencies for teams that want lockfile-based versioning. Use the [CI setup](github-actions.md) for builds that should run entirely on GitHub.

The standalone launcher works from the extracted folder too. In a temporary cloud task you can use the absolute path to that file without installing for the account. Upload or pre-stage the archive using the workspace's approved file transfer route. It includes Node, browser automation dependencies and Chromium. A separate project build may need its own network access. A managed workspace must permit local processes, loopback sockets and headless browsers.

## If a launch fails

- Run `./browsey doctor`. For an unsupported CPU, pick the other archive for that OS. On Windows with an existing WSL installation, extract the matching Linux archive **inside** the Linux filesystem and run it there. Native Windows is unsupported.
- Linux targets glibc systems with Chromium's standard shared libraries. Very small containers can lack them. On a supported Ubuntu or Debian host the environment owner can run `./runtime/bin/node ./runtime/node_modules/playwright-core/cli.js install-deps chromium` in the extracted folder. This can use administrator privileges and change system packages. Browsey never runs it automatically.
- The included browser is headless. For headed verification set `AGENT_BROWSER_EXECUTABLE_PATH` to a full compatible Chrome or Chromium executable. Clear an invalid override to return to the bundled browser.
- An unrelated `~/.local/bin/browsey` will block installation. Use the extracted command directly. Do not replace another installation without its owner's approval.

## Upgrade or remove

Run the newer archive's installer. It keeps the previous copy available for active sessions and switches the link after success. Repeating installation of the same active build checks it again. No shell startup files are changed.

To remove an account installation, finish active sessions and inspect `readlink ~/.local/bin/browsey`. Only remove that link if it points inside `~/.local/share/browsey/standalone/`. Remove unwanted build directories there once unused. `~/.browsey` contains separate runtime state and evidence. Leave that data and any project files alone unless you intend to remove them.
