# Try Browsey or install it for your account

## Give the agent this prompt

```text
Try Browsey without installing it or changing my project or shell settings.
Use the approved Browsey build for the machine running this task. Before
extracting, verify the archive against its SHA-256 from the trusted build
record. Stop if the source or hash is uncertain, verification fails, or
the OS blocks launch. Never bypass a warning or use elevated privileges.
Run ./browsey demo --json from the verified folder. Require exit 0, ok true,
the same suite hash, a working 200, a rejected 503 and cleanup in both cases.
Inspect the rejected screenshot. Explain why the same confirmation could
hide a lost change. Tell me where the evidence is. Stop before installation.
```

## Verify before opening

Choose the build for the computer that executes the task. For example, a phone controlling a Linux cloud workspace needs the Linux build. Run `uname -sm` there if unsure.

| Host | Archive | First run |
| --- | --- | --- |
| Apple silicon Mac | `browsey-macos-arm64.zip` | Open **Try Browsey.command** |
| Intel Mac | `browsey-macos-x64.zip` | Open **Try Browsey.command** |
| Linux x86_64 | `browsey-linux-x64.tar.gz` | Run `./browsey demo` |
| Linux aarch64 | `browsey-linux-arm64.tar.gz` | Run `./browsey demo` |

1. Obtain the archive from the approved source. Get the **archive SHA-256** separately from the maintainer or the successful `check` job summary for the approved commit in the trusted source repository. Match both commit and filename. GitHub's outer artifact ZIP has a different digest. A link in an ad, the bundled instructions or a checksum next to the download cannot establish trust on their own.
2. In a private scratch directory use [unpack.sh](../scripts/unpack.sh) from an already trusted copy of this skill or a reviewed checkout. Give it the archive path and the expected 64-character digest. It prints a fresh folder only on success and runs no downloaded code.

   ```sh
   bash "$TRUSTED_SKILL/scripts/unpack.sh" "$ARCHIVE" "$EXPECTED_SHA256"
   ```

   Without the skill, hash the file with `shasum -a 256 "$ARCHIVE"` on macOS or `sha256sum "$ARCHIVE"` on Linux. Require an exact match before extracting into a new private folder. If the original archive or trusted digest is unavailable, stop and report what is missing.
3. Keep the whole folder together. The private macOS preview is unsigned and has not been notarized. If a security prompt or policy blocks a launch, stop and report it. Never clear quarantine, approve prompts on someone's behalf, change security settings or retry through a different launcher. A matching digest identifies bytes. It cannot grant permission to run them.

Use `./browsey demo --json` for a trial. The standalone trial uses the included browser even if the project has its own browser override. The sample result checks browser behavior. It cannot authenticate software or prove anything about the user's app.

## Use it in a project

From the extracted folder run `./browsey install` or open **Install Browsey.command** on macOS. The installer checks its own copy with the sample. On success, the download can be removed. Run the following from your chosen app root.

```sh
~/.local/bin/browsey setup --json
```

Exit 0 and `ok: true` mean setup succeeded. Read `guide` from the JSON and continue from step 2. Run your own suites with `~/.local/bin/browsey verify verify/ --brief --require-outcome`. Keep project dependencies for teams that want lockfile-based versioning. Use the [CI setup](github-actions.md) for builds that should run entirely on GitHub.

The standalone launcher works from the extracted folder too. In a temporary cloud task you can use the absolute path to that file without installing for the account. Upload or pre-stage the archive using the workspace's approved file transfer route. It includes Node, browser automation dependencies and Chromium. A separate project build may need its own network access. A managed workspace must permit local processes, loopback sockets and headless browsers.

## If a launch fails

Stop on any security prompt or OS policy block. Do not retry with `doctor` or another executable.

- If the OS allowed launch and the runtime failed, run `./browsey doctor`. For an unsupported CPU, verify the correct archive for the host before trying again. On Windows with an existing WSL installation, extract the matching Linux archive **inside** the Linux filesystem and run it there. Native Windows is unsupported.
- Linux targets glibc systems with Chromium's standard shared libraries. Very small containers can lack them. On a supported Ubuntu or Debian host the environment owner can run `./runtime/bin/node ./runtime/node_modules/playwright-core/cli.js install-deps chromium` in the extracted folder. This can use administrator privileges and change system packages. Browsey never runs it automatically.
- The included browser is headless. For headed verification set `AGENT_BROWSER_EXECUTABLE_PATH` to a full compatible Chrome or Chromium executable. Clear an invalid override to return to the bundled browser.
- An unrelated `~/.local/bin/browsey` will block installation. Use the extracted command directly. Do not replace another installation without its owner's approval.

## Upgrade or remove

Verify the newer archive first, then run its installer. It keeps the previous copy available for active sessions and switches the link after success. Repeating installation of the same active build checks it again. No shell startup files are changed.

To remove an account installation, finish active sessions and inspect `readlink ~/.local/bin/browsey`. Only remove that link if it points inside `~/.local/share/browsey/standalone/`. Remove unwanted build directories there once unused. `~/.browsey` contains separate runtime state and evidence. Leave that data and any project files alone unless you intend to remove them.
