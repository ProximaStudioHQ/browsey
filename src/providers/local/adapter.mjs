import { applyEmulation } from "./emulation.mjs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { clickObstruction, positionForPress } from "./pointer.mjs";
import { resolveActionTarget } from "../../actions/resolution.mjs";
import { LABEL } from "../../core/labels.mjs";
import {
  redactEvidenceData,
  redactEvidenceString,
  redactKnownValues,
  writeEvidenceArtifact,
} from "../../core/evidence.mjs";
import { detectChallenge } from "../../core/challenge.mjs";
import {
  createChallengeReceipt,
  createErrorReceipt,
  createReceipt,
  createCommandRejectedReceipt,
  createUnsupportedSessionPromptReceipt,
} from "../../core/receipts.mjs";
import { evaluatePostcondition } from "../../core/postconditions.mjs";
import { selectorObservation, selectorVisibilityExpression, visibilitySelector } from "../../core/selector-visibility.mjs";
import { createSession, snapshotNativeCapabilities } from "../../core/sessions.mjs";
import {
  createProviderContext,
  getOperationRuntimeContext,
  getProviderContext,
  getSessionLeaseRuntimeContext,
  getStartRuntimeContext,
  getTypedValues,
  getStopRuntimeContext,
  withoutOperationRuntimeContext,
} from "../../core/provider-context.mjs";
import { STATUS } from "../../core/statuses.mjs";
import { createSessionId, createId } from "../../core/ids.mjs";
import {
  TRACE_EVENT,
  recordTraceEvent,
  summarizeCommandForTrace,
} from "../../core/traces.mjs";
import { validatePageMapInput } from "../../core/validation.mjs";
import {
  denyFilterCommand,
  publicCommandLogValues,
  summarizePublicCommandOutput,
} from "../../core/commands.mjs";
import {
  ACTIVE_SURFACE_SNAPSHOT_COMMAND,
  ACTION_OBSERVATION_MAX_ELEMENTS,
  ACTION_OBSERVATION_SNAPSHOT_COMMAND,
  PAGE_MAP_SNAPSHOT_COMMAND,
  buildExecuteCode,
  commandVerb,
  decodeScreenshotBytes,
  normalizePageMap,
  parseOpenUrl,
  shellQuote,
  snapshotHasDialog,
  snapshotText,
  summarizePageMapExecuteOutput,
  summarizeScreenshotExecuteOutput,
} from "../agent-browser-commands.mjs";
import {
  OBSERVER_GLOBAL_KEY,
  buildObserverReadbackSource,
  buildObserverResetSource,
  buildObserverSource,
  scrubNetworkOrigins,
  shapeObserverReport,
} from "../../core/browser-observer.mjs";
import { readProfile, readStorageStateFile, writeProfile } from "../../core/profiles.mjs";
import { transformScreenshot } from "../../screenshots/transform.mjs";
import {
  assertNetworkPolicyAddresses,
  isProtocolReadOnlyPolicy,
} from "../../core/network-policy.mjs";
import { runShell as defaultRunShell } from "./exec.mjs";
import { PAGE_INSTRUMENTATION } from "../page-instrumentation.mjs";
import { resolveLocalBrowserEnvironment } from "./browser-runtime.mjs";
import {
  armProtocolReadOnlyGuard,
  PROTOCOL_GUARD_CONTROL,
} from "./protocol-guard.mjs";
import {
  getInternalActionContext,
  scrubInternalActionValue,
} from "../../actions/internal-context.mjs";

const PROVIDER = "local";
const require = createRequire(import.meta.url);
const AGENT_BROWSER_BIN_DIRECTORY = join(
  dirname(dirname(require.resolve("agent-browser/package.json"))),
  ".bin",
);

const LOCAL_LIFECYCLE_CAPABILITIES = Object.freeze({
  schema_version: 1,
  provider: PROVIDER,
  session_prompt: false,
  sessionless_prompt: false,
  command: "raw_passthrough",
  page_map: true,
  start_options: Object.freeze({
    initial_url: true,
    profile_key: true,
    storage_state: true,
    viewport: true,
    live_view: false,
    network_policy: true,
  }),
  residential_proxy: false,
  captcha_solving: false,
});

const OBSERVER_MAX_NETWORK = 120;
const STOP_BUDGETS = new WeakMap();

// Native console/errors commands. Both buffers accumulate for the whole
// session and survive navigation, and NEITHER is cleared by the adapter:
//   - `errors --clear` is broken in agent-browser v0.25.4 (prints a bare ✗,
//     exits 0, does NOT clear — probed live);
//   - `console --clear` works but is destructive: clearing at a step boundary
//     wipes entries logged since the previous read (session-start load logs,
//     between-step stragglers) before anything observed them.
// Per-step deltas therefore come from a ring-aware tail diff (`ringDelta`)
// against the accumulating buffers, never from clearing.
const CONSOLE_READ_COMMAND = "agent-browser --json console";
const PAGE_ERRORS_READ_COMMAND = "agent-browser --json errors";
const CONSOLE_SOURCE = "agent-browser-console";
const DEFAULT_AGENT_BROWSER_IDLE_TIMEOUT_MS = 5 * 60_000;
const AGENT_BROWSER_IDLE_CLEANUP_BUFFER_MS = 60_000;

export function createLocalAdapter(options = {}) {
  return new LocalAdapter(options);
}

export class LocalAdapter {
  #runShell;
  #provider;
  #capabilities;
  #lifecycle;
  #execDecorator;
  #browserEnvironment;
  #resolveBrowserEnvironment;
  #resolveHost;
  #connectOverCDP;
  #sessions = new Map();

  constructor(options = {}) {
    this.#runShell = options.runShell ?? defaultRunShell;
    this.#provider = normalizeProviderName(options.name);
    this.#capabilities = snapshotNativeCapabilities(
      options.capabilities ?? LOCAL_LIFECYCLE_CAPABILITIES,
      this.#provider,
    );
    // Optional browser-acquisition lifecycle. Default (local) self-launches
    // Chromium on the first `open` and needs neither hook. A remote runtime
    // (e.g. Steel) injects onAcquire — provision the remote session on start —
    // and onRelease — tear it down on stop.
    this.#lifecycle = options.lifecycle ?? null;
    // Optional per-command decorator: (session, code, safeTrace) =>
    // { exec, trace }. A
    // remote runtime uses it to inject its CDP target (e.g. `--cdp <wss-url>`)
    // into EVERY agent-browser invocation — the per-invocation shell model means
    // there is no persistent connection to hold, so each command must carry it.
    // `exec` is run; `trace` is the redacted form recorded to the trace log (the
    // CDP URL carries an API key and must never be traced). `safeTrace` lets the
    // decorator retain its provider marker without reconstructing a command
    // whose value-bearing argv positions were already removed. Default:
    // execute `code` and record `safeTrace`.
    this.#execDecorator = options.execDecorator ?? null;
    // Only the local runtime needs a browser executable. Resolve once, lazily,
    // so Steel's remote CDP adapter never depends on a host browser and tests
    // with injected shell transports remain cheap.
    this.#browserEnvironment = null;
    this.#resolveHost = options.resolveHost;
    this.#connectOverCDP = options.connectOverCDP;
    this.#resolveBrowserEnvironment = this.#provider === PROVIDER
      ? () => (options.resolveBrowserEnvironment ?? resolveLocalBrowserEnvironment)({
          env: options.headed ? { ...(options.env ?? process.env), AGENT_BROWSER_HEADED: "true" } : options.env ?? process.env,
        })
      : null;
  }

  get name() {
    return this.#provider;
  }

  capabilities() {
    return this.#capabilities;
  }

  async [PROTOCOL_GUARD_CONTROL](input = {}) {
    const { session_id: sessionId, operation } = input;
    const session = this.#sessions.get(sessionId);
    if (!session || session.lifecycle_state !== "active" || !session.protocol_guard) {
      throw new Error("Protocol guard is unavailable for this session.");
    }
    if (operation === "mark_dispatch") {
      session.protocol_guard.markDispatch();
      session.protocol_dispatch_observed = true;
    } else if (operation === "inspect_control") {
      return session.protocol_guard.inspectControl(input);
    } else if (operation === "inspect_get_form") {
      return session.protocol_guard.inspectGetForm(input);
    } else if (operation === "inspect_click_button") {
      return session.protocol_guard.inspectClickButton(input);
    } else if (operation === "inspect_button_metadata") {
      return session.protocol_guard.inspectButtonMetadata(input);
    } else if (operation === "count_semantic") {
      return session.protocol_guard.countSemantic(input);
    } else if (operation === "inspect_result_proofs") {
      return session.protocol_guard.inspectResultProofs(input);
    } else if (operation !== "status") {
      throw new TypeError("Unknown protocol guard control operation.");
    }
    session.protocol_guard.assertHealthy({
      after_dispatch: session.protocol_dispatch_observed,
    });
    return session.protocol_guard.attestation();
  }

  async start_session(input = {}, context = {}) {
    context = createProviderContext(context, this.#provider);
    const sessionId = getStartRuntimeContext(context)?.session_id ?? createSessionId(context.idFactory);
    const sessionName = createId("abx", context.idFactory);
    const managedLease = getSessionLeaseRuntimeContext(context);
    const session = {
      session_id: sessionId,
      session_name: sessionName,
      current_url: null,
      agent_browser_idle_timeout_ms: managedLease
        ? Math.min(managedLease.idle_ms, managedLease.hard_ms) +
          AGENT_BROWSER_IDLE_CLEANUP_BUFFER_MS
        : null,
      profile_key: input.profile_key ?? null,
      profile_writeback: input.profile_writeback !== false,
      lifecycle_state: "active",
      cleanup: {
        profile_attempted: false,
        pending_profile: null,
        close_confirmed: false,
        release_confirmed: !this.#lifecycle?.onRelease,
      },
      // Watcher attestation state: the nonce the network-observer readback must
      // echo (set at every injection), and the ring-delta tails (identity of
      // the last-seen entry) into the two accumulating native buffers.
      instrumented: Boolean(context[PAGE_INSTRUMENTATION]),
      observer_marker: null,
      console_tail: null,
      page_error_tail: null,
      pending_evidence_values: new Set(),
      network_policy: input.network_policy ?? null,
      protocol_guard: null,
      protocol_dispatch_observed: false,
    };
    let browserTouched = false;

    try {
      await assertNetworkPolicyAddresses(session.network_policy, {
        provider: this.#provider,
        ...(this.#resolveHost ? { resolveHost: this.#resolveHost } : {}),
      });
    } catch (error) {
      await recordProviderError(context, "start_session", error);
      return providerErrorReceipt("start_session", {}, context, error);
    }

    if (this.#resolveBrowserEnvironment) {
      try {
        assertOperationActive(context);
        await this.#resolvedBrowserRuntime();
      } catch (error) {
        // Discovery/configuration failure happens before a local browser or
        // tracked session exists, so the caller never inherits cleanup duty.
        this.#browserEnvironment = null;
        await recordProviderError(context, "start_session", error);
        return createErrorReceipt("start_session", LABEL.PROVIDER_FAILED,
          "Local Chromium could not be prepared. No browser session started.",
          { provider: this.#provider, retry_hint: "Run browsey doctor and browsey setup with the same installation." }, context);
      }
    }
    this.#sessions.set(sessionId, session);

    try {
      assertOperationActive(context);
      // Remote runtimes provision + `connect` to their CDP URL before any
      // command runs; the local default has no hook and self-launches on `open`.
      // runCommand accepts a `trace` override so secret-bearing commands (a
      // connect URL carries the API key) never reach the trace log.
      if (this.#lifecycle?.onAcquire) {
        await this.#lifecycle.onAcquire({
          session,
          signal: getOperationRuntimeContext(context)?.signal,
          runCommand: (code, opts = {}) =>
            this.#execRaw(session, code, input.timeout_ms, context, opts.trace ?? code),
        });
        assertOperationActive(context);
      }

      // Session state comes from EITHER a persisted profile_key OR an injected
      // storage_state file path (the suite parser enforces XOR; if both are
      // somehow present, profile_key wins as the durable source). Either way it
      // resolves to a Playwright storage_state object reseeded after the open.
      const sessionState = session.profile_key
        ? await readProfile(context, session.profile_key)
        : input.storage_state
          ? await readStorageStateFile(input.storage_state)
          : null;
      assertOperationActive(context);

      // Launch blank when an observer or protocol policy must attach before
      // navigation. The session's agent-browser process still owns the tab.
      const guarded = isProtocolReadOnlyPolicy(session.network_policy);
      let cdpUrl;
      if (guarded || session.instrumented || input.emulation) {
        browserTouched = true;
        cdpUrl = await this.#prepareBlankTarget(
          session,
          input.timeout_ms,
          context,
        );
      }
      if (session.instrumented) {
        await context[PAGE_INSTRUMENTATION].connect(cdpUrl, input.timeout_ms);
      }
      if (input.emulation) {
        const { chromium } = await import("playwright-core");
        const browser = await chromium.connectOverCDP(cdpUrl, { timeout: Math.min(input.timeout_ms ?? 10000, 10000) });
        session.deviceBrowser = browser;
        const pages = browser.contexts().flatMap(c => c.pages()).filter(p => !p.url().startsWith("chrome://"));
        if (pages.length !== 1 || pages[0].url() !== "about:blank") throw Error("Device emulation requires one blank tab.");
        await pages[0].setViewportSize(input.viewport);
        await applyEmulation(pages[0], input.viewport, input.emulation);
        assertOperationActive(context);
      }
      if (guarded) {
        session.protocol_guard = await armProtocolReadOnlyGuard({
          cdp_url: cdpUrl,
          allowed_hosts: session.network_policy.allowed_hosts,
          ...(this.#connectOverCDP
            ? { connectOverCDP: this.#connectOverCDP }
            : {}),
        });
        session.protocol_guard.assertHealthy();
      }

      // Instrumented sessions already have a page and viewport at this point.
      // Other sessions launch on open and apply the viewport afterwards.
      if (input.url) {
        browserTouched = true;
        const opened = await this.#navigate(
          session,
          ["open", input.url],
          input.timeout_ms,
          context,
          sessionState,
        );
        if (!opened.ok) {
          const receipt = navigationFailedReceipt("start_session", session, opened, context);
          const cleanupConfirmed = await this.#cleanupFailedStart(
            session,
            input.timeout_ms,
            context,
            browserTouched,
          );
          return cleanupConfirmed
            ? receipt
            : startCleanupFailedReceipt(session, receipt.label, context);
        }
        session.protocol_guard?.assertHealthy();
      }

      if (input.viewport && !session.instrumented && !input.emulation) {
        browserTouched = true;
        const output = await this.#exec(
          session,
          viewportCommand(input.viewport),
          input.timeout_ms,
          context,
        );
        if (output.exit_code !== 0 || output.killed) {
          const receipt = startOptionFailedReceipt(
            session,
            "viewport",
            output,
            context,
          );
          const cleanupConfirmed = await this.#cleanupFailedStart(
            session,
            input.timeout_ms,
            context,
            browserTouched,
          );
          return cleanupConfirmed
            ? receipt
            : startCleanupFailedReceipt(session, receipt.label, context);
        }
      }

      assertOperationActive(context);

      const publicSession = createSession({
        session_id: sessionId,
        provider: this.#provider,
        current_url: session.current_url,
        live_view_url: null,
        capabilities: this.capabilities(),
      });

      return createReceipt(
        {
          operation: "start_session",
          ok: true,
          session_id: sessionId,
          provider: this.#provider,
          current_url: session.current_url,
          session: publicSession,
        },
        context,
      );
    } catch (error) {
      const cleanupConfirmed = await this.#cleanupFailedStart(
        session,
        input.timeout_ms,
        context,
        browserTouched,
      );
      if (cleanupConfirmed) {
        await recordProviderError(context, "start_session", error);
        return providerErrorReceipt(
          "start_session",
          { session_id: sessionId },
          context,
          error,
        );
      }
      await recordProviderErrorAncillary(context, "start_session", error);
      return startCleanupFailedReceipt(session, LABEL.PROVIDER_FAILED, context);
    }
  }

  async stop_session(input = {}, context = {}) {
    context = createProviderContext(context, this.#provider);
    initializeStopBudget(context, input.timeout_ms);
    const sessionId = input.session_id ?? null;
    const session = this.#sessions.get(sessionId);

    if (!session || session.lifecycle_state === "stopped") {
      return stoppedReceipt(sessionId, context);
    }

    if (session.lifecycle_state === "closing") {
      return cleanupFailedReceipt(sessionId, context);
    }

    session.lifecycle_state = "closing";
    try {
      assertStopBudget(context);

      if (
        session.profile_key &&
        session.profile_writeback &&
        !session.cleanup.profile_attempted
      ) {
        session.cleanup.profile_attempted = true;
        try {
          const capture = await this.#captureStorageState(session, input.timeout_ms, context);
          // Capture stays in memory until authoritative cleanup is confirmed.
          // A failed or empty capture never clobbers a durable profile.
          if (capture.ok && !capture.degenerate) {
            session.cleanup.pending_profile = capture.state;
          }
        } catch (error) {
          if (error instanceof StopInterruptedError) throw error;
          await recordProviderErrorAncillary(context, "stop_session", error);
        }
      }

      if (!session.cleanup.close_confirmed) {
        session.protocol_guard?.beginCleanup();
        await session.deviceBrowser?.close().catch(() => {});
        const closed = await this.#exec(
          session,
          ["close"],
          input.timeout_ms,
          context,
          undefined,
          {
            onTransportSettled(output) {
              if (output.exit_code === 0 && !output.killed) {
                session.cleanup.close_confirmed = true;
              }
            },
            traceAncillary: true,
          },
        );
        if (closed.exit_code !== 0 || closed.killed) {
          throw new Error("Browser runtime close was not confirmed.");
        }
      }

      if (!session.cleanup.release_confirmed) {
        const stage = stopStageOptions(input.timeout_ms, context);
        await this.#lifecycle.onRelease({
          session,
          timeout_ms: stage.timeout_ms,
          signal: stage.signal,
        });
        session.cleanup.release_confirmed = true;
        assertStopBudget(context);
      }

      session.lifecycle_state = "stopped";
      session.protocol_guard?.finishCleanup({
        close_confirmed: session.cleanup.close_confirmed,
      });

      const pendingProfile = session.cleanup.pending_profile;
      session.cleanup.pending_profile = null;
      if (pendingProfile && canRunOptionalStopStage(context)) {
        try {
          await writeProfile(context, session.profile_key, pendingProfile);
        } catch (error) {
          // Profile persistence is post-cleanup and cannot turn confirmed
          // teardown into a false cleanup failure. It is deliberately not retried.
          await recordProviderErrorAncillary(context, "stop_session", error);
        }
      }
      return stoppedReceipt(sessionId, context, session);
    } catch (error) {
      const cleanupConfirmed = authoritativeCleanupConfirmed(session);
      if (session.lifecycle_state === "stopped") {
        return stoppedReceipt(sessionId, context, session);
      }
      session.lifecycle_state = cleanupConfirmed ? "stopped" : "cleanup_failed";
      if (!(error instanceof StopInterruptedError && getStopRuntimeContext(context)?.signal.aborted)) {
        await recordProviderErrorAncillary(context, "stop_session", error);
      }
      return cleanupConfirmed && !(error instanceof StopInterruptedError)
        ? stoppedReceipt(sessionId, context, session)
        : cleanupFailedReceipt(sessionId, context);
    }
  }

  async run_prompt(input = {}, context = {}) {
    context = createProviderContext(context, this.#provider);
    return createUnsupportedSessionPromptReceipt(
      { session_id: input.session_id ?? null, provider: this.#provider },
      context,
    );
  }

  async run_command(input = {}, context = {}) {
    context = createProviderContext(context, this.#provider);
    if (commandVerb(input.command) === "page_map") {
      return this.page_map(input, context);
    }

    const sessionId = input.session_id ?? null;
    const session = this.#sessions.get(sessionId);

    if (!session || session.lifecycle_state !== "active") {
      return sessionExpiredReceipt("run_command", sessionId, context);
    }

    if (session.deviceBrowser && input.command[0]?.toLowerCase() === "set") {
      return createCommandRejectedReceipt("run_command", "Start another session to change emulated device dimensions.", { session_id: sessionId }, context);
    }
    if (session.deviceBrowser && !session.deviceBrowser.isConnected()) {
      return createCommandRejectedReceipt("run_command", "Device emulation disconnected. Start another session.", { session_id: sessionId }, context);
    }
    const internalAction = getInternalActionContext(context);
    const denied = internalAction ? { ok: true } : denyFilterCommand(input.command);
    if (!denied.ok) {
      return createCommandRejectedReceipt(
        "run_command",
        denied.message,
        { session_id: sessionId, provider: this.#provider },
        context,
      );
    }

    const suppressRawEvidence = internalAction?.suppress_raw_evidence === true;
    const commandSensitiveValues = internalAction || session.instrumented
      ? []
      : publicCommandLogValues(input.command);
    for (const value of commandSensitiveValues) {
      session.pending_evidence_values.add(value);
    }

    try {
      session.protocol_guard?.assertHealthy({
        after_dispatch: session.protocol_dispatch_observed,
      });
      let beforeState = { url: session.current_url };
      if (["page_changed", "url_changed"].includes(input.postcondition?.kind)) {
        const observation = await this.#observeState(session, input.timeout_ms, context);
        if (!observation.ok) {
          return postconditionObservationFailedReceipt("run_command", session, null, observation, context);
        }
        beforeState = observation.state;
      }

      // Agent Browser can report a named link in its snapshot but fail to
      // find it by role. Resolve once before dispatch. Never retry a click
      // after a failed provider response, which might follow a real write.
      let argv = input.command;
      const link = !internalAction && !session.protocol_guard && namedLinkTarget(argv);
      if (link) {
        const observed = await this.#observeActionState(session, input.timeout_ms, context);
        const match = observed.ok ? resolveActionTarget(observed.state, link) : observed;
        if (!match.ok || !/^e\d+$/.test(match.resolution.ref)) {
          return createErrorReceipt("run_command", match.label ?? LABEL.OBSERVATION_FAILED,
            "Expected one actionable named link in a complete page observation.",
            { session_id: sessionId, provider: this.#provider }, context);
        }
        argv = [argv[3], "@" + match.resolution.ref];
      }
      if (argv[0] === "mouse" && argv[1] === "down" && argv[2] === "--target") {
        if (session.protocol_guard) return createCommandRejectedReceipt("run_command",
          "Targeted pointer presses are unavailable in guarded sessions.", { session_id: sessionId }, context);
        const positioned = await positionForPress(argv[3], (code, trace) =>
          this.#execRaw(session, code, input.timeout_ms, context, trace));
        if (!positioned) return createErrorReceipt("run_command", LABEL.TARGET_NOT_ACTIONABLE,
          "Pointer press needs one CSS match whose center receives input in the viewport.",
          { session_id: sessionId, provider: this.#provider }, context);
        argv = ["mouse", "down"];
      }
      if (internalAction?.click_target && !session.protocol_guard && this.#provider === PROVIDER) {
        const obstruction = await clickObstruction(internalAction.click_target.role, argv[1], (code, trace) =>
          this.#execRaw(session, code, input.timeout_ms, context, trace));
        if (obstruction) return createErrorReceipt("run_command", LABEL.TARGET_NOT_ACTIONABLE,
          "Another element covers the click target.", {
            session_id: sessionId, provider: this.#provider, details: { mutation_started: false },
            retry_hint: "The target center is covered by " + obstruction + ". Remove the obstruction before clicking.",
          }, context);
      }
      const command = buildExecuteCode(argv, input.screenshot ?? null);

      // Step-boundary prep: reset the injected network observer so this step's
      // network evidence reflects only this step (no-op if not installed). The
      // native console/errors buffers are deliberately NOT cleared — clearing
      // destroys unread entries (session-start load logs, between-step
      // stragglers); their per-step deltas come from the ring-aware tail diff
      // at capture time instead.
      const lean = !internalAction && !session.instrumented && input.lean === true && ["get", "is"].includes(command.verb);
      if (!lean && !session.instrumented && !suppressRawEvidence && command.evidence_kind !== "screenshot") {
        await this.#resetObserver(session, input.timeout_ms, context,
          command.verb === "click" && !session.protocol_guard && this.#provider === PROVIDER && argv[1]?.length <= 512 ? argv[1] : null);
      }

      const output = await this.#exec(
        session,
        argv,
        input.timeout_ms,
        context,
        command,
        internalAction?.trace_command ? { trace_command: internalAction.trace_command } : {},
      );
      let receiptOutput =
        command.evidence_kind === "screenshot"
          ? summarizeScreenshotExecuteOutput(output)
          : internalAction
            ? output
            : summarizePublicCommandOutput(input.command, output);
      if (internalAction?.mode === "dispatch") {
        receiptOutput = scrubInternalActionValue(receiptOutput, context);
      }
      let evidence = {};

      if (output.exit_code !== 0 || output.killed) {
        return createReceipt(
          {
            operation: "run_command",
            ok: false,
            session_id: sessionId,
            provider: this.#provider,
            label: output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED,
            current_url: session.current_url,
            output: receiptOutput,
            ...(output.killed || /CDP error|renderer.*(?:hung|timeout)|Target closed/i.test(output.stderr + output.stdout)
              ? { retry_hint: "Check session status and stop the unresponsive browser before starting another session. Check the result before repeating a write." } : {}),
            error: {
              label: output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED,
              message: output.killed
                ? "Browser provider command execution timed out."
                : "Browser provider command execution failed.",
            },
          },
          context,
        );
      }

      if (command.verb === "open") {
        const openedUrl = parseOpenUrl(input.command);
        if (openedUrl) session.current_url = openedUrl;
        await this.#injectObserver(session, input.timeout_ms, context);
      }

      if (!internalAction && !session.instrumented && !session.protocol_guard) {
        // A document navigation clears the page observer. Read the browser URL
        // directly and keep credentials, query strings and fragments out of discovery.
        let location;
        if (command.verb === "get" && argv[1] === "url") location = output;
        else if (["click", "dblclick", "press", "back", "forward", "reload", "tab", "wait"].includes(command.verb)) {
          location = await this.#exec(session, ["get", "url"], input.timeout_ms, context).catch(() => null);
        }
        if (location?.exit_code === 0 && !location.killed) {
          const page = parseOpenUrl(["open", location.stdout.trim()]);
          if (page && /^https?:/.test(page)) {
            const { origin, pathname } = new URL(page);
            session.current_url = redactKnownValues(origin + pathname, [...session.pending_evidence_values], "current_url");
          }
        }
      }

      if (lean) {
        evidence = {
          network: { watched: false, reason: "lean_read" },
          console: { watched: false, reason: "lean_read" },
        };
      } else if (suppressRawEvidence) {
        if (!session.instrumented && internalAction.mode === "dispatch" && command.verb !== "open") {
          await this.#injectObserver(session, input.timeout_ms, context);
        }
      } else if (command.evidence_kind === "screenshot") {
        const screenshot = await this.#writeScreenshotEvidence(
          output,
          session,
          context,
          input.screenshot ?? null,
        );
        if (!screenshot) {
          return createErrorReceipt("run_command", LABEL.OBSERVATION_FAILED,
            "Browser capture succeeded but Browsey could not store the screenshot.",
            { session_id: sessionId, provider: this.#provider, retry_hint: "Check free space and artifact directory permissions." }, context);
        }
        evidence = { screenshot };
        receiptOutput = summarizeScreenshotExecuteOutput(output, screenshot.byte_length);
      } else if (!session.instrumented) {
        // Network capture-window disclosure: on `open` steps the observer only
        // attaches after the navigation completes, so this step's network
        // evidence starts post-load (load-time requests are architecturally
        // unrecordable with an eval-injected observer). On every other step the
        // observer was primed before the command ran — the window is full.
        const captureWindow = command.verb === "open" ? "post-load" : "full";
        const typedValues = [
          ...session.pending_evidence_values,
          ...getTypedValues(context),
        ];
        // Keep both artifacts when a proof or protocol check can still fail.
        const omitEmpty = context.artifact_store?.rolling && !session.protocol_guard
          && (input.postcondition?.kind ?? "none") === "none";
        const consoleEvidence = await this.#captureConsoleEvidence(
          session,
          input.timeout_ms,
          context,
          typedValues,
          omitEmpty,
        );
        const networkEvidence = await this.#captureNetworkEvidence(
          session,
          input.timeout_ms,
          context,
          captureWindow,
          typedValues,
          omitEmpty,
        );
        evidence = { ...evidence, ...consoleEvidence, ...networkEvidence };
        if (command.verb === "click") evidence.pointer ??= { on_target: null, tag: null };
        else delete evidence.pointer;

        // Prime the NEXT step's network window. If this command navigated
        // (link click, form submit), the page global was wiped and this step's
        // readback already (correctly) reported watched:false; re-injecting now
        // means a navigation blinds only the step it happened in, never the
        // rest of the suite. Open steps were re-injected above.
        if (command.verb !== "open") {
          await this.#injectObserver(session, input.timeout_ms, context);
        }
      }

      const postcondition = await this.#evaluatePostcondition(
        session,
        input,
        context,
        beforeState,
        receiptOutput,
      );
      if (!postcondition.ok) {
        if ("observation_failed" in postcondition && postcondition.observation_failed) {
          return postconditionObservationFailedReceipt(
            "run_command",
            session,
            receiptOutput,
            postcondition,
            context,
          );
        }
        return postconditionFailedReceipt("run_command", session, receiptOutput, postcondition.result, context);
      }

      session.protocol_guard?.assertHealthy({
        after_dispatch: session.protocol_dispatch_observed,
      });

      return createReceipt(
        {
          operation: "run_command",
          ok: true,
          session_id: sessionId,
          provider: this.#provider,
          current_url: session.current_url,
          evidence,
          output: receiptOutput,
        },
        context,
      );
    } catch (error) {
      await recordProviderError(context, "run_command", error);
      return providerErrorReceipt("run_command", { session_id: sessionId }, context, error);
    }
  }

  async observe_action_state(input = {}, context = {}) {
    context = createProviderContext(context, this.#provider);
    const sessionId = input.session_id ?? null;
    const session = this.#sessions.get(sessionId);
    if (!session || session.lifecycle_state !== "active") {
      return {
        ok: false,
        label: LABEL.SESSION_EXPIRED,
        message: "Browser session is unknown, stopped, or expired.",
      };
    }

    try {
      session.protocol_guard?.assertHealthy({
        after_dispatch: session.protocol_dispatch_observed,
      });
    } catch (error) {
      return {
        ok: false,
        label: protocolErrorLabel(error),
        message: "Protocol guard rejected action-state observation.",
      };
    }
    const observation = await this.#observeActionState(session, input.timeout_ms, context);
    if (!observation.ok) {
      return {
        ok: false,
        label: observation.label ?? LABEL.OBSERVATION_FAILED,
        message: observation.message ?? "Action state observation failed.",
      };
    }
    const challenge = detectChallenge(observation.state);
    if (challenge) {
      return { ok: false, label: challenge.label, message: challenge.description };
    }
    return { ok: true, state: observation.state };
  }

  async page_map(input = {}, context = {}) {
    context = createProviderContext(context, this.#provider);
    const validation = validatePageMapInput(input, context);
    if (!validation.ok) return validation.receipt;

    const options = validation.input;
    const sessionId = options.session_id;
    const session = this.#sessions.get(sessionId);

    if (!session || session.lifecycle_state !== "active") {
      return sessionExpiredReceipt("page_map", sessionId, context);
    }

    try {
      session.protocol_guard?.assertHealthy({
        after_dispatch: session.protocol_dispatch_observed,
      });
      const deadlineAt = Date.now() + options.timeout_ms;
      const output = await this.#execRaw(session, PAGE_MAP_SNAPSHOT_COMMAND, options.timeout_ms, context);

      if (output.exit_code !== 0 || output.killed) {
        return createReceipt(
          {
            operation: "page_map",
            ok: false,
            session_id: sessionId,
            provider: this.#provider,
            label: output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED,
            current_url: session.current_url,
            output: summarizePageMapExecuteOutput(output, redactEvidenceString),
            error: {
              label: output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED,
              message: output.killed
                ? "Browser provider page_map execution timed out."
                : "Browser provider page_map execution failed.",
            },
          },
          context,
        );
      }

      let activeOutput = null;
      const activeTimeout = deadlineAt - Date.now();
      if (activeTimeout >= 1000 && snapshotHasDialog(output, output)) {
        try {
          const candidate = await this.#execRaw(
            session,
            ACTIVE_SURFACE_SNAPSHOT_COMMAND,
            activeTimeout,
            context,
          );
          if (candidate.exit_code === 0 && !candidate.killed) activeOutput = candidate;
        } catch (error) {
          await recordProviderError(context, "page_map.active_surface", error);
        }
      }

      const normalized = normalizePageMap(
        output,
        output,
        session,
        options,
        undefined,
        activeOutput,
      );
      if (!normalized.ok) {
        return createReceipt(
          {
            operation: "page_map",
            ok: false,
            session_id: sessionId,
            provider: this.#provider,
            label: LABEL.ACTION_FAILED,
            current_url: session.current_url,
            output: summarizePageMapExecuteOutput(output, redactEvidenceString),
            error: { label: LABEL.ACTION_FAILED, message: normalized.message },
          },
          context,
        );
      }

      if (normalized.page_map.url) {
        session.current_url = normalized.page_map.url;
      }
      session.protocol_guard?.assertHealthy({
        after_dispatch: session.protocol_dispatch_observed,
      });

      const challenge = detectChallenge(normalized.page_map);
      if (challenge) {
        return createChallengeReceipt(
          "page_map",
          challenge.label,
          challenge.description,
          { session_id: sessionId, provider: this.#provider, current_url: session.current_url },
          context,
        );
      }

      return createReceipt(
        {
          operation: "page_map",
          ok: true,
          session_id: sessionId,
          provider: this.#provider,
          current_url: session.current_url,
          page_map: normalized.page_map,
        },
        context,
      );
    } catch (error) {
      await recordProviderError(context, "page_map", error);
      return providerErrorReceipt("page_map", { session_id: sessionId }, context, error);
    }
  }

  // --- internal transport -------------------------------------------------

  async #prepareBlankTarget(session, timeoutMs, context) {
    const opened = await this.#exec(
      session,
      ["open", "about:blank"],
      timeoutMs,
      context,
      undefined,
      { omit_allowed_domains: true },
    );
    if (opened.exit_code !== 0 || opened.killed) {
      throw new Error("Could not launch a blank browser page for CDP attachment.");
    }
    if (typeof session.steel_cdp_url === "string" && session.steel_cdp_url !== "") {
      return session.steel_cdp_url;
    }
    const result = await this.#execRaw(
      session,
      "agent-browser --json get cdp-url",
      timeoutMs,
      context,
      "agent-browser --json get cdp-url",
    );
    const cdpUrl = parseCdpUrl(result);
    if (cdpUrl === null) {
      throw new Error("Could not obtain the local browser CDP URL.");
    }
    return cdpUrl;
  }

  async #cleanupFailedStart(session, timeoutMs, context, browserTouched) {
    const cleanupContext = withoutOperationRuntimeContext(context);
    if (!browserTouched) {
      session.cleanup.close_confirmed = true;
    } else if (!session.cleanup.close_confirmed) {
      try {
        session.protocol_guard?.beginCleanup();
        await session.deviceBrowser?.close().catch(() => {});
        const closed = await this.#exec(
          session,
          ["close"],
          timeoutMs,
          cleanupContext,
          undefined,
          {
            onTransportSettled(output) {
              if (output.exit_code === 0 && !output.killed) {
                session.cleanup.close_confirmed = true;
              }
            },
            traceAncillary: true,
          },
        );
        if (closed.exit_code !== 0 || closed.killed) {
          throw new Error("Browser runtime close was not confirmed.");
        }
      } catch (error) {
        await recordProviderErrorAncillary(cleanupContext, "start_session_cleanup", error);
      }
    }
    if (
      session.cleanup.close_confirmed &&
      this.#lifecycle?.onRelease &&
      !session.cleanup.release_confirmed
    ) {
      try {
        await this.#lifecycle.onRelease({ session, timeout_ms: timeoutMs });
        session.cleanup.release_confirmed = true;
      } catch (error) {
        await recordProviderErrorAncillary(cleanupContext, "start_session_cleanup", error);
      }
    }
    if (authoritativeCleanupConfirmed(session)) {
      session.lifecycle_state = "stopped";
      session.protocol_guard?.finishCleanup({ close_confirmed: true });
      this.#sessions.delete(session.session_id);
      if (this.#resolveBrowserEnvironment) this.#browserEnvironment = null;
      return true;
    }
    session.lifecycle_state = "cleanup_failed";
    return false;
  }

  // Run a public agent-browser argv command (built via the shared helper).
  async #exec(session, argv, timeoutMs, context, prebuilt, execution = {}) {
    // Private probes can include caller data. Keep the script out of both
    // the shell's argument list and the browser client's argument list.
    if (argv[0] === "eval" && argv.length === 2) {
      return this.#execRaw(session, "agent-browser eval --stdin", timeoutMs, context,
        execution.trace_command ?? "[internal browser probe]", { ...execution, stdin: argv[1] });
    }
    const command = prebuilt ?? buildExecuteCode(argv);
    return this.#execRaw(
      session,
      command.code,
      timeoutMs,
      context,
      execution.trace_command ?? summarizeCommandForTrace(argv),
      execution,
    );
  }

  // Run a raw agent-browser command string, prefixed with the per-session env.
  // `traceCommand` is the string recorded in the trace; sensitive call-sites
  // (observer inject, cookies/storage set) pass a fixed placeholder so the
  // payload bytes NEVER reach the trace log — redaction is structural, not a
  // regex over an already shell-quoted blob.
  async #execRaw(session, code, timeoutMs, context, traceCommand = code, execution = {}) {
    // A remote runtime decorates every command with its CDP target. `exec` is
    // what runs; `trace` is the API-key-free form. The decorator also receives
    // the already-safe command summary so it never needs to recover redacted
    // positional values from executable shell code.
    const { exec, trace } = this.#execDecorator
      ? this.#execDecorator(session, code, traceCommand)
      : { exec: code, trace: traceCommand };
    // Export rather than prefixing a single shell statement. Screenshot is a
    // compound pipeline, and an assignment before its first `tmp=...` command
    // would not reach the later agent-browser child process.
    const idleTimeout = session.agent_browser_idle_timeout_ms === null
      ? ""
      : ` export AGENT_BROWSER_IDLE_TIMEOUT_MS=${shellQuote(
          String(session.agent_browser_idle_timeout_ms),
        )};`;
    const allowedDomains =
      session.network_policy === null || execution.omit_allowed_domains === true
      ? ""
      : ` export AGENT_BROWSER_ALLOWED_DOMAINS=${shellQuote(
          session.network_policy.allowed_hosts.join(","),
        )};`;
    const prefixed =
      `export AGENT_BROWSER_SESSION=${shellQuote(
        session.session_name,
      )};${idleTimeout}${allowedDomains} ${exec}`;
    const stage = operationStageOptions(timeoutMs, context);
    const runtime = await this.#resolvedBrowserRuntime();
    const raw = await this.#runShell(prefixed, {
      ...(execution.stdin !== undefined && { stdin: execution.stdin }),
      timeout_ms: stage.timeout_ms,
      ...(stage.signal ? { signal: stage.signal } : {}),
      ...(runtime?.env ? { env: prependAgentBrowserBin(runtime.env) } : {}),
    });
    assertOperationActive(context);
    const output = normalizeExecuteOutput(raw);
    execution.onTransportSettled?.(output);
    assertStopBudget(context);
    if (execution.traceAncillary) {
      await recordProviderCallAncillary(context, trace, output);
    } else {
      await recordProviderCall(context, trace, output);
    }
    return output;
  }

  async #resolvedBrowserRuntime() {
    if (!this.#resolveBrowserEnvironment) return null;
    if (!this.#browserEnvironment) {
      this.#browserEnvironment = Promise.resolve().then(this.#resolveBrowserEnvironment);
    }
    let runtime;
    try {
      runtime = await this.#browserEnvironment;
    } catch {
      throw new Error("Local browser environment discovery failed.");
    }
    if (runtime?.error) {
      throw new Error("Configured local browser executable is unavailable.");
    }
    return runtime;
  }

  async #navigate(session, argv, timeoutMs, context, sessionState) {
    const openedUrl = parseOpenUrl(argv);
    if (openedUrl && openedUrl !== "about:blank") {
      session.protocol_guard?.beginNavigation();
    }
    const output = await this.#exec(session, argv, timeoutMs, context);
    if (output.exit_code !== 0 || output.killed) {
      return { ok: false, output };
    }
    if (openedUrl) session.current_url = openedUrl;

    if (sessionState) {
      await this.#reseedStorageState(session, sessionState, timeoutMs, context);
      if (isProtocolReadOnlyPolicy(session.network_policy) && openedUrl) {
        const reseeded = await this.#exec(
          session,
          ["open", openedUrl],
          timeoutMs,
          context,
        );
        if (reseeded.exit_code !== 0 || reseeded.killed) {
          return { ok: false, output: reseeded };
        }
      }
    }
    await this.#injectObserver(session, timeoutMs, context);
    return { ok: true, output };
  }

  async #injectObserver(session, timeoutMs, context) {
    if (session.instrumented) return;
    // Fresh nonce per injection. Recorded on the session BEFORE the exec so a
    // swallowed injection still leaves an expectation the readback cannot
    // satisfy — watched:true is only ever earned by the marker round-tripping.
    const marker = createId("obm", context.idFactory);
    session.observer_marker = marker;
    const source = buildObserverSource(OBSERVER_MAX_NETWORK, marker);
    const base64 = Buffer.from(source, "utf8").toString("base64");
    await this.#execRaw(
      session,
      `agent-browser eval -b ${shellQuote(base64)}`,
      timeoutMs,
      context,
      "agent-browser eval -b '[observer-source]'",
    );
  }

  async #resetObserver(session, timeoutMs, context, selector) {
    await this.#execRaw(
      session,
      `agent-browser eval ${shellQuote(buildObserverResetSource(selector))}`,
      timeoutMs,
      context,
    );
  }

  // Console evidence comes from agent-browser's NATIVE console/errors buffers
  // (zero injection, survives navigation), not the injected observer:
  //   - `--json console`: console.* messages;
  //   - `--json errors`: uncaught exceptions / page errors, folded in as
  //     level:"error" issues.
  // Both buffers accumulate session-wide, so each is diffed with a ring-aware
  // tail delta (`ringDelta`). Attribution: a step's console evidence is
  // everything since the previous capturing step's read — entries logged
  // between steps, during session start, or before step 1 (load-time console
  // errors of the target page) are attributed to the FIRST step that observes
  // them. Steps that capture no console evidence (screenshot steps) leave the
  // tails untouched, so nothing is ever silently dropped between reads.
  // `watched` is a VERIFIED claim: true only when BOTH reads round-tripped as
  // well-formed success payloads AND both tail deltas were sound (last-seen
  // entry still present — a rotated-out tail means the true delta is
  // unknowable). Entries captured on an unwatched step are still reported as
  // best-effort facts, but can never produce a pass.
  async #captureConsoleEvidence(session, timeoutMs, context, sensitiveValues = [], omitEmpty = false) {
    const consoleOut = await this.#execRaw(session, CONSOLE_READ_COMMAND, timeoutMs, context);
    const errorsOut = await this.#execRaw(session, PAGE_ERRORS_READ_COMMAND, timeoutMs, context);

    const messages = parseAgentBrowserJsonList(consoleOut, "messages");
    const pageErrors = parseAgentBrowserJsonList(errorsOut, "errors");

    // Tails only advance on a successful read: after a failed read, the next
    // successful one diffs from the last KNOWN point (over-attribution to a
    // later step, never a silent gap).
    let messagesDelta = { ok: false, entries: [] };
    if (messages.ok) {
      messagesDelta = ringDelta(session.console_tail, messages.list);
      session.console_tail = messagesDelta.tail;
    }
    let errorsDelta = { ok: false, entries: [] };
    if (pageErrors.ok) {
      errorsDelta = ringDelta(session.page_error_tail, pageErrors.list);
      session.page_error_tail = errorsDelta.tail;
    }

    const watched = messages.ok && pageErrors.ok && messagesDelta.ok && errorsDelta.ok;

    const entries = redactKnownValues([
      ...messagesDelta.entries.map(normalizeConsoleMessage),
      ...errorsDelta.entries.map(normalizePageError),
    ], sensitiveValues);
    const issues = entries.filter((entry) => ["error", "warn"].includes(entry.level));

    const consoleArtifact = omitEmpty && watched && !entries.length ? null : await writeEvidenceArtifact(context, {
      kind: "console_log",
      name: "console_log",
      session_id: session.session_id,
      content_type: "application/json",
      data: { console: entries, issues, watched },
      metadata: { provider: providerFromContext(context), source: CONSOLE_SOURCE },
    });

    // Once both accumulating native buffers were read successfully, every
    // entry that could contain an older submitted value has crossed this
    // provenance-aware redaction pass. Failed reads keep the values pending so
    // a later successful delta cannot disclose them. What the page logs from now
    // on is covered by the session's typed values, which the client passes along.
    if (messages.ok && pageErrors.ok) {
      session.pending_evidence_values.clear();
    }

    // Inline, capped, redacted summary on the receipt — see the note on
    // #captureNetworkEvidence; the same redaction contract applies.
    return {
      ...(consoleArtifact && { console_log: consoleArtifact }),
      console: { ...summarizeConsoleEvidence(entries, issues), watched },
    };
  }

  // Network evidence stays on the injected observer: nothing native exposes
  // fetch/XHR results, so re-injection after navigation remains structural.
  // `watched` is a VERIFIED claim: the readback must echo the nonce marker
  // embedded at the most recent injection. A swallowed injection, a mid-step
  // full-page navigation (global wiped mid-step), or a failed/unparseable
  // readback all leave the marker unmatched => false. Entries captured on an
  // unwatched step are still reported as best-effort facts, but can never
  // produce a pass.
  // `capture_window` discloses the observed span: "post-load" on open steps
  // (the observer attaches after navigation completes, so load-time requests
  // are architecturally unrecordable), "full" when the observer was primed
  // before the command ran.
  async #captureNetworkEvidence(
    session,
    timeoutMs,
    context,
    captureWindow,
    sensitiveValues = [],
    omitEmpty = false,
  ) {
    const output = await this.#execRaw(
      session,
      `agent-browser eval ${shellQuote(buildObserverReadbackSource())}`,
      timeoutMs,
      context,
    );
    const readbackOk = output.exit_code === 0 && !output.killed;
    const report = shapeObserverReport(readbackOk ? output.stdout : null);
    const watched =
      readbackOk && report.marker !== null && report.marker === session.observer_marker;

    // Local has no provider cdp/live-view origin to scrub (unlike Firecrawl's
    // cdpUrl), so the origins list is empty by design; the call documents that
    // the same shaping path can scrub remote origins when wired to CDP later.
    const network = redactKnownValues(
      scrubNetworkOrigins(report.network, []),
      sensitiveValues,
    );
    const failingNetwork = redactKnownValues(report.failingNetwork, sensitiveValues);

    const networkArtifact = omitEmpty && watched && !network.length && !failingNetwork.length ? null : await writeEvidenceArtifact(context, {
      kind: "network_log",
      name: "network_log",
      session_id: session.session_id,
      content_type: "application/json",
      data: { network, failing: failingNetwork, watched, capture_window: captureWindow },
      metadata: { provider: providerFromContext(context), source: OBSERVER_GLOBAL_KEY },
    });

    // Inline, capped, redacted console/network summary on the receipt. The
    // artifact refs above stay canonical, but the verification layer
    // (`src/verify/assertions.mjs`) reads these entries straight off the receipt
    // for `no_console_errors` / `no_failed_requests`, with no artifact-store
    // round-trip. Each entry is run through the canonical `redactEvidenceData`
    // (key-name + secret-shaped substring scrubbing), and network URLs are
    // additionally query-string- and basic-auth-stripped for the inline copy.
    // Caps bound the payload size. Redaction is best-effort, not a guarantee:
    // treat the inline summary as reduced, not provably secret-free.
    return {
      ...(watched && report.pointer && { pointer: report.pointer }),
      ...(networkArtifact && { network_log: networkArtifact }),
      network: {
        ...summarizeNetworkEvidence(network, failingNetwork),
        watched,
        capture_window: captureWindow,
      },
    };
  }

  async #observeState(session, timeoutMs, context, selector = null) {
    try {
      const output = selector === null
        ? await this.#execRaw(session, PAGE_MAP_SNAPSHOT_COMMAND, timeoutMs, context)
        : await this.#exec(session, ["eval", selectorVisibilityExpression(selector)], timeoutMs,
          context, undefined, { trace_command: "[check selector visibility]" });
      if (output.exit_code !== 0 || output.killed) {
        return {
          ok: false,
          label: output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED,
          message: output.killed
            ? "Postcondition observation timed out."
            : "Postcondition observation failed.",
          output,
        };
      }

      if (selector !== null) return selectorObservation(output, session.current_url);
      const pageMap = normalizePageMap(output, output, session, {
        scope: "viewport",
        include_bounds: true,
        include_selectors: true,
        include_values: true,
        max_elements: 100,
      });
      if (!pageMap.ok) {
        return { ok: false, label: LABEL.POSTCONDITION_FAILED, message: pageMap.message, output };
      }

      if (pageMap.page_map.url) session.current_url = pageMap.page_map.url;

      return {
        ok: true,
        state: { url: session.current_url, text: snapshotText(output, output), page_map: pageMap.page_map },
        output,
      };
    } catch (error) {
      await recordProviderError(context, "run_command", error);
      return { ok: false, error };
    }
  }

  async #observeActionState(session, timeoutMs, context) {
    try {
      const output = await this.#execRaw(
        session,
        ACTION_OBSERVATION_SNAPSHOT_COMMAND,
        timeoutMs,
        context,
      );
      if (output.exit_code !== 0 || output.killed) {
        return {
          ok: false,
          label: output.killed ? LABEL.TIMEOUT : LABEL.OBSERVATION_FAILED,
          message: output.killed
            ? "Action state observation timed out."
            : "Action state observation failed.",
        };
      }

      const normalized = normalizePageMap(output, output, session, {
        mode: "action",
        scope: "document",
        include_bounds: true,
        include_selectors: true,
        include_values: true,
        max_elements: ACTION_OBSERVATION_MAX_ELEMENTS,
      });
      if (!normalized.ok) {
        return {
          ok: false,
          label: LABEL.OBSERVATION_FAILED,
          message: normalized.message,
        };
      }

      if ("url_observed" in normalized.page_map && normalized.page_map.url_observed && normalized.page_map.url) {
        session.current_url = normalized.page_map.url;
      }
      return { ok: true, state: normalized.page_map };
    } catch (error) {
      await recordProviderError(context, "run_command", error);
      return {
        ok: false,
        label: LABEL.OBSERVATION_FAILED,
        message: "Action state observation failed.",
      };
    }
  }

  async #evaluatePostcondition(session, input, context, beforeState, commandOutput) {
    const postcondition = input.postcondition ?? { kind: "none" };
    const kind = postcondition.kind ?? "none";
    if (kind === "none") {
      return { ok: true, result: evaluatePostcondition(postcondition) };
    }

    let afterState = { url: session.current_url, text: commandOutput?.stdout ?? "" };

    if (needsPostconditionObservation(kind)) {
      const observation = await this.#observeState(session, input.timeout_ms, context, visibilitySelector(postcondition));
      if (!observation.ok) return { ok: false, observation_failed: true, ...observation };
      afterState = observation.state;
    }

    const result = evaluatePostcondition(postcondition, { before: beforeState, after: afterState });
    await recordPostconditionTrace(context, postcondition, result);
    return { ok: result.ok, result };
  }

  async #writeScreenshotEvidence(output, session, context, options = null) {
    const bytes = decodeScreenshotBytes(output.stdout);
    const transformed = await transformScreenshot(bytes, options);
    const artifact = await writeEvidenceArtifact(context, {
      kind: "screenshot",
      name: "screenshot",
      session_id: session.session_id,
      content_type: transformed.content_type,
      data: transformed.data,
      metadata: {
        provider: providerFromContext(context),
        source: "agent-browser-screenshot",
        ...transformed.metadata,
      },
    }).catch(() => null);
    if (!artifact) return null;
    return {
      ...artifact,
      byte_length: transformed.data.byteLength,
      ...transformed.metadata,
    };
  }

  // --- profile / storage_state -------------------------------------------

  // agent-browser sets ONE cookie / ONE localStorage entry per call (it has no
  // bulk/JSON form), so reseed iterates the storage_state and emits a command
  // per item. Every token is shell-quoted; the traced form is a fixed
  // placeholder so no cookie/localStorage payload byte ever reaches the log.
  async #reseedStorageState(session, state, timeoutMs, context) {
    const cookies = Array.isArray(state?.cookies) ? state.cookies : [];
    for (const cookie of cookies) {
      await this.#execRaw(
        session,
        buildCookieSetCommand(cookie),
        timeoutMs,
        context,
        "agent-browser cookies set '[storage-state]'",
      );
    }

    const localStorage = collectLocalStorage(state);
    for (const entry of localStorage) {
      await this.#execRaw(
        session,
        buildLocalStorageSetCommand(entry),
        timeoutMs,
        context,
        "agent-browser storage local set '[storage-state]'",
      );
    }
  }

  // Capture cookies + localStorage. Returns ok:false if EITHER capture command
  // failed/timed out, and degenerate:true if both came back empty — so the
  // caller never overwrites a good profile with empty state on a transient
  // failure (the spike's destructive sharp edge).
  async #captureStorageState(session, timeoutMs, context) {
    // agent-browser prints plain `name=value` lines WITHOUT `--json`; only the
    // `--json` form emits the wrapped { success, data } payload we can parse.
    const cookiesOut = await this.#execRaw(session, "agent-browser --json cookies get", timeoutMs, context);
    const storageOut = await this.#execRaw(session, "agent-browser --json storage local get", timeoutMs, context);

    // cookies live at data.cookies (array); localStorage at data.data (OBJECT
    // map). A capture is ok ONLY if BOTH --json reads are well-formed successes.
    const cookiesParsed = parseAgentBrowserJsonData(cookiesOut);
    const storageParsed = parseAgentBrowserJsonData(storageOut);
    const captureOk = cookiesParsed.ok && storageParsed.ok;

    const cookies = mapAgentBrowserCookies(cookiesParsed.data?.cookies);
    const localStorage = localStorageEntriesFromMap(storageParsed.data?.data);
    const origin = originFromUrl(session.current_url);
    const state = {
      cookies,
      origins: localStorage.length > 0 ? [{ origin, localStorage }] : [],
    };

    return {
      ok: captureOk,
      degenerate: cookies.length === 0 && localStorage.length === 0,
      state,
    };
  }
}

function prependAgentBrowserBin(env) {
  const currentPath = typeof env.PATH === "string" ? env.PATH : "";
  const fallbackEntries = currentPath
    .split(delimiter)
    .filter((entry) => entry !== "" && entry !== AGENT_BROWSER_BIN_DIRECTORY);
  return {
    ...env,
    // `close` is the authoritative normal teardown. This daemon-owned timer is
    // the crash backstop for direct SDK/replay callers whose process is killed
    // before their finally block can call stop_session. It is scoped to the one
    // AGENT_BROWSER_SESSION and never uses `close --all`.
    AGENT_BROWSER_IDLE_TIMEOUT_MS:
      typeof env.AGENT_BROWSER_IDLE_TIMEOUT_MS === "string" &&
        env.AGENT_BROWSER_IDLE_TIMEOUT_MS.trim() !== ""
        ? env.AGENT_BROWSER_IDLE_TIMEOUT_MS
        : String(DEFAULT_AGENT_BROWSER_IDLE_TIMEOUT_MS),
    PATH: [AGENT_BROWSER_BIN_DIRECTORY, ...fallbackEntries].join(delimiter),
  };
}

function viewportCommand(viewport) {
  return ["set", "viewport", String(viewport.width), String(viewport.height)];
}

// --- native console/errors parsing ------------------------------------------

// agent-browser `--json` output is `{ success, data: { <key>: [...] }, error }`.
// Anything that is not a well-formed success payload — nonzero exit, timeout,
// unparseable stdout, success:false, missing list — is ok:false, which the
// caller surfaces as watched:false (never a silent empty capture).
function parseAgentBrowserJsonList(output, key) {
  if (output.exit_code !== 0 || output.killed) return { ok: false, list: [] };
  try {
    const parsed = JSON.parse(output.stdout);
    const list = parsed?.success === true ? parsed?.data?.[key] : null;
    return Array.isArray(list) ? { ok: true, list } : { ok: false, list: [] };
  } catch {
    return { ok: false, list: [] };
  }
}

// Native console message -> the `{ level, text }` entry shape the verification
// layer asserts over. Playwright reports "warning"; assertions expect "warn".
function normalizeConsoleMessage(message) {
  const type = typeof message?.type === "string" ? message.type : "log";
  return {
    level: type === "warning" ? "warn" : type,
    text: String(message?.text ?? ""),
  };
}

function normalizePageError(entry) {
  return { level: "error", text: String(entry?.text ?? "") };
}

// Per-step delta over an accumulating drop-oldest ring buffer, keyed by the
// IDENTITY of the last-seen entry (fingerprint + index), never by length
// arithmetic: a saturated ring keeps a constant length while rotating, so a
// length cursor would return an empty delta forever while fresh entries scroll
// past unseen. Semantics:
//   - no tail yet (first capture, or the buffer was empty last read): the
//     whole buffer is the delta;
//   - tail found — at its remembered index (fast path) or scanned DOWNWARD to
//     cover rotation (drop-oldest only ever moves entries down): delta =
//     entries after it;
//   - tail not found (rotated out under saturation, or the daemon restarted
//     with a fresh buffer): some span was lost unseen, so the delta is
//     incomplete — ok:false, re-baseline to the current end. The current buffer
//     contents ARE still returned as best-effort facts: under drop-oldest,
//     everything still present is provably newer than the lost tail, so none of
//     it was reported before.
// Known limit: if the tail's fingerprint recurs (identical repeated errors)
// during a rotation, the scan may match a later duplicate and under-report the
// span between; the fast-path index check keeps the common no-rotation case
// exact.
function ringDelta(tail, list) {
  const nextTail =
    list.length > 0
      ? { fingerprint: ringFingerprint(list[list.length - 1]), index: list.length - 1 }
      : null;

  if (!tail) {
    return { ok: true, entries: list, tail: nextTail };
  }

  if (tail.index < list.length && ringFingerprint(list[tail.index]) === tail.fingerprint) {
    return { ok: true, entries: list.slice(tail.index + 1), tail: nextTail };
  }

  for (let i = Math.min(tail.index, list.length) - 1; i >= 0; i -= 1) {
    if (ringFingerprint(list[i]) === tail.fingerprint) {
      return { ok: true, entries: list.slice(i + 1), tail: nextTail };
    }
  }

  return { ok: false, entries: list, tail: nextTail };
}

function ringFingerprint(entry) {
  try {
    return JSON.stringify(entry) ?? String(entry);
  } catch {
    return String(entry);
  }
}

// Inline receipt summary caps. Independent of the observer ring-buffer caps;
// these bound what rides on the receipt itself so it never carries an unbounded
// payload even if the buffers grow.
const INLINE_CONSOLE_CAP = 40;
const INLINE_NETWORK_CAP = 60;

function summarizeConsoleEvidence(consoleEntries, consoleIssues) {
  const entries = Array.isArray(consoleEntries) ? consoleEntries : [];
  const issues = Array.isArray(consoleIssues) ? consoleIssues : [];
  return {
    entries: capInlineEntries(entries, INLINE_CONSOLE_CAP).map(redactConsoleEntry),
    issues: capInlineEntries(issues, INLINE_CONSOLE_CAP).map(redactConsoleEntry),
    total: entries.length,
    truncated: entries.length > INLINE_CONSOLE_CAP,
  };
}

function summarizeNetworkEvidence(networkEntries, failingEntries) {
  const entries = Array.isArray(networkEntries) ? networkEntries : [];
  const failing = Array.isArray(failingEntries) ? failingEntries : [];
  return {
    entries: capInlineEntries(entries, INLINE_NETWORK_CAP).map(redactNetworkEntry),
    failing: capInlineEntries(failing, INLINE_NETWORK_CAP).map(redactNetworkEntry),
    total: entries.length,
    truncated: entries.length > INLINE_NETWORK_CAP,
  };
}

// Keep the most recent entries (ring buffers append, so the tail is freshest).
function capInlineEntries(list, cap) {
  return list.length > cap ? list.slice(list.length - cap) : list;
}

// The inline copy bypasses writeEvidenceArtifact, so it must redact itself with
// the SAME canonical rules (key-name + secret-shaped substrings), not a weaker
// hand-rolled subset. Console entries pass straight through redactEvidenceData.
function redactConsoleEntry(entry) {
  return redactEvidenceData(entry);
}

// Network entries get the canonical redaction PLUS aggressive URL reduction:
// the inline copy drops the whole query string (a `?token=`/`?api_key=` carrier)
// and any basic-auth credentials. The full URL survives only on the canonical
// artifact-store copy, which the inline summary is not.
function redactNetworkEntry(entry) {
  const redacted = redactEvidenceData(entry);
  if (redacted && typeof redacted === "object" && typeof redacted.url === "string") {
    return { ...redacted, url: stripUrlSecrets(redacted.url) };
  }
  return redacted;
}

function stripUrlSecrets(url) {
  return url
    .split("?")[0]
    .replace(/(\/\/)[^/\s:@]+:[^/\s:@]+@/g, "$1[redacted]@");
}

function normalizeExecuteOutput(raw) {
  return {
    stdout: typeof raw?.stdout === "string" ? raw.stdout : "",
    stderr: typeof raw?.stderr === "string" ? raw.stderr : "",
    result: raw?.result === undefined ? null : raw.result,
    exit_code: Number.isInteger(raw?.exit_code) ? raw.exit_code : 0,
    killed: raw?.killed === true,
  };
}

function collectLocalStorage(state) {
  if (Array.isArray(state?.localStorage)) return state.localStorage;
  const origins = Array.isArray(state?.origins) ? state.origins : [];
  return origins.flatMap((entry) =>
    Array.isArray(entry?.localStorage) ? entry.localStorage : [],
  );
}

// Extract the `data` object from an agent-browser `--json` success payload
// ({ success, data, error }). ok:false on nonzero exit, kill, unparseable
// stdout, success!==true, or a non-object data — so a plain `name=value` dump
// (the non-json output) can never masquerade as a successful capture.
function parseAgentBrowserJsonData(output) {
  if (output.exit_code !== 0 || output.killed) return { ok: false, data: null };
  try {
    const parsed = JSON.parse(output.stdout);
    if (parsed?.success !== true || parsed?.data == null || typeof parsed.data !== "object") {
      return { ok: false, data: null };
    }
    return { ok: true, data: parsed.data };
  } catch {
    return { ok: false, data: null };
  }
}

function parseCdpUrl(output) {
  const parsed = parseAgentBrowserJsonData(output);
  if (!parsed.ok) return null;
  const candidates = [
    parsed.data.url,
    parsed.data.cdpUrl,
    parsed.data.cdp_url,
    parsed.data.value,
  ];
  return candidates.find((value) => (
    typeof value === "string" && /^wss?:\/\//.test(value)
  )) ?? null;
}

// agent-browser cookie -> Playwright storage_state cookie. expires is kept as-is
// (seconds; -1 = session). sameSite is normalized to Playwright's exact
// Strict|Lax|None (dropped otherwise); httpOnly/secure default to false.
function mapAgentBrowserCookies(list) {
  if (!Array.isArray(list)) return [];
  return list.map((c) => {
    const cookie = {
      name: String(c?.name ?? ""),
      value: String(c?.value ?? ""),
      domain: typeof c?.domain === "string" ? c.domain : "",
      path: typeof c?.path === "string" ? c.path : "/",
      expires: Number.isFinite(c?.expires) ? c.expires : -1,
      httpOnly: c?.httpOnly === true,
      secure: c?.secure === true,
    };
    const sameSite = normalizeSameSite(c?.sameSite);
    if (sameSite) cookie.sameSite = sameSite;
    return cookie;
  });
}

function normalizeSameSite(value) {
  if (typeof value !== "string") return null;
  const v = value.toLowerCase();
  if (v === "strict") return "Strict";
  if (v === "lax") return "Lax";
  if (v === "none") return "None";
  return null;
}

// localStorage arrives as a { key: value } object map at data.data; Playwright
// storage_state wants a [{ name, value }] list.
function localStorageEntriesFromMap(map) {
  if (map == null || typeof map !== "object" || Array.isArray(map)) return [];
  return Object.entries(map).map(([name, value]) => ({ name: String(name), value: String(value) }));
}

// Build one `agent-browser cookies set <name> <value> [flags]` command. Only
// flags that apply are emitted; a session cookie (expires <= 0 / -1) omits
// --expires so it stays session-scoped. Every token is shell-quoted.
function buildCookieSetCommand(cookie) {
  const tokens = [
    "agent-browser",
    "cookies",
    "set",
    shellQuote(String(cookie?.name ?? "")),
    shellQuote(String(cookie?.value ?? "")),
  ];
  if (typeof cookie?.domain === "string" && cookie.domain !== "") {
    tokens.push("--domain", shellQuote(cookie.domain));
  }
  if (typeof cookie?.path === "string" && cookie.path !== "") {
    tokens.push("--path", shellQuote(cookie.path));
  }
  if (cookie?.httpOnly === true) tokens.push("--httpOnly");
  if (cookie?.secure === true) tokens.push("--secure");
  const sameSite = normalizeSameSite(cookie?.sameSite);
  if (sameSite) tokens.push("--sameSite", shellQuote(sameSite));
  if (Number.isFinite(cookie?.expires) && cookie.expires > 0) {
    tokens.push("--expires", shellQuote(String(cookie.expires)));
  }
  return tokens.join(" ");
}

function buildLocalStorageSetCommand(entry) {
  return `agent-browser storage local set ${shellQuote(String(entry?.name ?? ""))} ${shellQuote(String(entry?.value ?? ""))}`;
}

function originFromUrl(url) {
  if (typeof url !== "string" || url === "") return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function needsPostconditionObservation(kind) {
  return kind !== "none";
}

async function recordPostconditionTrace(context, postcondition, result) {
  await safeRecordProviderTrace(context, {
    type: TRACE_EVENT.POSTCONDITION,
    operation: "run_command",
    provider: providerFromContext(context),
    input: { postcondition, details: result.details },
    ok: result.ok,
    label: result.label,
  });
}

// `command` is already trace-safe: sensitive call-sites pass a fixed
// placeholder into #execRaw, so no payload bytes ever reach this function.
async function recordProviderCall(context, command, output) {
  const ok = output.exit_code === 0 && !output.killed;
  await safeRecordProviderTrace(context, {
    type: TRACE_EVENT.PROVIDER_CALL,
    operation: "run_command",
    provider: providerFromContext(context),
    input: {
      command,
      exit_code: output.exit_code,
      killed: output.killed,
      stdout_length: output.stdout.length,
      stderr_length: output.stderr.length,
    },
    ok,
    label: ok ? null : output.killed ? LABEL.TIMEOUT : LABEL.ACTION_FAILED,
  });
}

async function recordProviderError(context, operation, error) {
  const message = String(error?.message ?? "");
  await safeRecordProviderTrace(context, {
    type: TRACE_EVENT.PROVIDER_ERROR,
    operation,
    provider: providerFromContext(context),
    input: {
      error: {
        label: LABEL.PROVIDER_FAILED,
        message_present: message.length > 0,
        message_length: message.length,
      },
    },
    ok: false,
    label: LABEL.PROVIDER_FAILED,
  });
}

async function recordProviderCallAncillary(context, command, output) {
  try {
    await recordProviderCall(context, command, output);
  } catch {
    // Cleanup confirmation outranks managed trace availability.
  }
}

async function recordProviderErrorAncillary(context, operation, error) {
  try {
    await recordProviderError(context, operation, error);
  } catch {
    // Stop diagnostics cannot prevent or undo authoritative teardown.
  }
}

async function safeRecordProviderTrace(context, fields) {
  try {
    await recordTraceEvent(context, fields);
  } catch (error) {
    if (context.trace?.strict === true) throw error;
  }
}

function stoppedReceipt(sessionId, context, session = null) {
  return createReceipt(
    {
      operation: "stop_session",
      ok: true,
      session_id: sessionId,
      provider: providerFromContext(context),
      status: STATUS.STOPPED,
      label: LABEL.TASK_SUCCEEDED,
      ...(session?.protocol_guard
        ? { output: { protocol_read_only: session.protocol_guard.attestation() } }
        : {}),
    },
    context,
  );
}

function navigationFailedReceipt(operation, session, opened, context) {
  return createReceipt(
    {
      operation,
      ok: false,
      session_id: session.session_id,
      provider: providerFromContext(context),
      label: opened.output?.killed ? LABEL.TIMEOUT : LABEL.NAVIGATION_FAILED,
      retry_hint: "Check the application URL, then run browsey doctor to check the local browser.",
      current_url: session.current_url,
      output: opened.output,
      error: {
        label: opened.output?.killed ? LABEL.TIMEOUT : LABEL.NAVIGATION_FAILED,
        message: opened.output?.killed
          ? "Browser provider navigation timed out."
          : "Browser provider navigation failed.",
      },
    },
    context,
  );
}

function startOptionFailedReceipt(session, option, output, context) {
  const label = output?.killed ? LABEL.TIMEOUT : LABEL.PROVIDER_FAILED;
  return createReceipt(
    {
      operation: "start_session",
      ok: false,
      session_id: session.session_id,
      provider: providerFromContext(context),
      label,
      current_url: session.current_url,
      output,
      error: {
        label,
        message: output?.killed
          ? `Browser provider ${option} configuration timed out.`
          : `Browser provider ${option} configuration failed.`,
      },
    },
    context,
  );
}

function startCleanupFailedReceipt(session, startLabel, context) {
  return createErrorReceipt(
    "start_session",
    LABEL.CLEANUP_FAILED,
    "Browser session startup failed and cleanup was not confirmed. Run browsey doctor to check the browser installation.",
    {
      session_id: session.session_id,
      provider: providerFromContext(context),
      current_url: session.current_url,
      details: { start_label: startLabel },
      retry_hint: "Retry stop_session with this session ID to finish cleanup.",
    },
    context,
  );
}

function providerErrorReceipt(operation, options, context, error = null) {
  const label = protocolErrorLabel(error);
  const privateBlocked = error?.code === "PRIVATE_NETWORK_BLOCKED";
  return createErrorReceipt(
    operation,
    label,
    privateBlocked
      ? "Private or loopback network access is blocked because allow_private_networks is false."
      : label === LABEL.EFFECT_UNCERTAIN
      ? "Protocol guard completeness was lost after dispatch."
      : label === LABEL.PROTOCOL_POLICY_VIOLATION
        ? "Protocol guard blocked a request outside the read-only policy."
        : label === LABEL.UNSUPPORTED_CAPABILITY
          ? "The browser provider cannot completely enforce protocol-read-only replay."
        : "Browser provider request failed.",
    {
      ...options,
      provider: providerFromContext(context),
      retry_hint: privateBlocked
        ? "For Local development targets, set network_policy.allow_private_networks: true."
        : label === LABEL.EFFECT_UNCERTAIN
        ? null
        : label === LABEL.PROTOCOL_POLICY_VIOLATION
          ? "Inspect the blocked request and restart the Recipe from node zero only after correcting its policy."
          : label === LABEL.UNSUPPORTED_CAPABILITY
            ? "Use a Local or Steel runtime with complete HTTP and WebSocket interception."
          : "Retry the operation or check the configured browser provider.",
    },
    context,
  );
}

function protocolErrorLabel(error) {
  if (error?.code === "UNSUPPORTED_CAPABILITY") return LABEL.UNSUPPORTED_CAPABILITY;
  if (error?.code === "EFFECT_UNCERTAIN") return LABEL.EFFECT_UNCERTAIN;
  if (error?.code === "PROTOCOL_POLICY_VIOLATION") {
    return LABEL.PROTOCOL_POLICY_VIOLATION;
  }
  return LABEL.PROVIDER_FAILED;
}

function sessionExpiredReceipt(operation, sessionId, context) {
  return createErrorReceipt(
    operation,
    LABEL.SESSION_EXPIRED,
    "Browser session is unknown, stopped, or expired.",
    {
      session_id: sessionId,
      provider: providerFromContext(context),
      retry_hint: "Start a new browser session.",
    },
    context,
  );
}

function postconditionFailedReceipt(operation, session, output, postcondition, context) {
  return createReceipt(
    {
      operation,
      ok: false,
      session_id: session.session_id,
      provider: providerFromContext(context),
      label: LABEL.POSTCONDITION_FAILED,
      current_url: session.current_url,
      output,
      error: { label: LABEL.POSTCONDITION_FAILED, message: postcondition.message },
    },
    context,
  );
}

function postconditionObservationFailedReceipt(operation, session, output, observation, context) {
  return createReceipt(
    {
      operation,
      ok: false,
      session_id: session.session_id,
      provider: providerFromContext(context),
      label: observation.label ?? LABEL.PROVIDER_FAILED,
      current_url: session.current_url,
      output: { command: output, observation: observation.output ?? null },
      error: {
        label: observation.label ?? LABEL.PROVIDER_FAILED,
        message: observation.message ?? "Postcondition observation failed.",
      },
    },
    context,
  );
}

function cleanupFailedReceipt(sessionId, context) {
  return createErrorReceipt(
    "stop_session",
    LABEL.PROVIDER_FAILED,
    "Browser provider cleanup was not confirmed.",
    {
      session_id: sessionId,
      provider: providerFromContext(context),
      retry_hint: "Retry stop_session to finish cleanup.",
    },
    context,
  );
}

function authoritativeCleanupConfirmed(session) {
  return session.cleanup.close_confirmed && session.cleanup.release_confirmed;
}

function providerFromContext(context) {
  return getProviderContext(context) ?? PROVIDER;
}

function normalizeProviderName(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : PROVIDER;
}

function stopStageOptions(timeoutMs, context) {
  const runtime = getStopRuntimeContext(context);
  if (!runtime) return { timeout_ms: timeoutMs, signal: null };
  if (runtime.signal.aborted) throw new StopInterruptedError();

  const budget = STOP_BUDGETS.get(context);
  const remaining = budget ? Math.floor(budget.expires_at - monotonicNow()) : null;
  if (remaining !== null && remaining <= 0) throw new StopInterruptedError();

  const requested = Number(timeoutMs);
  const bounded = remaining === null
    ? (Number.isFinite(requested) && requested > 0 ? requested : undefined)
    : (Number.isFinite(requested) && requested > 0 ? Math.min(requested, remaining) : remaining);
  return { timeout_ms: bounded, signal: runtime.signal };
}

function operationStageOptions(timeoutMs, context) {
  if (getStopRuntimeContext(context)) {
    return stopStageOptions(timeoutMs, context);
  }
  const runtime = getOperationRuntimeContext(context);
  if (runtime?.signal.aborted) throw new OperationInterruptedError();
  return {
    timeout_ms: timeoutMs,
    signal: runtime?.signal ?? null,
  };
}

function assertOperationActive(context) {
  if (getStopRuntimeContext(context)) return;
  if (getOperationRuntimeContext(context)?.signal.aborted) {
    throw new OperationInterruptedError();
  }
}

function assertStopBudget(context) {
  const runtime = getStopRuntimeContext(context);
  if (!runtime) return;
  const budget = STOP_BUDGETS.get(context);
  if (runtime.signal.aborted || (budget && budget.expires_at <= monotonicNow())) {
    throw new StopInterruptedError();
  }
}

function canRunOptionalStopStage(context) {
  const runtime = getStopRuntimeContext(context);
  const budget = STOP_BUDGETS.get(context);
  return !runtime || (!runtime.signal.aborted && (!budget || budget.expires_at > monotonicNow()));
}

function initializeStopBudget(context, timeoutMs) {
  if (!getStopRuntimeContext(context)) return;
  const duration = Number(timeoutMs);
  if (Number.isFinite(duration) && duration > 0) {
    STOP_BUDGETS.set(context, { expires_at: monotonicNow() + duration });
  }
}

function monotonicNow() {
  return performance.now();
}

class StopInterruptedError extends Error {
  constructor() {
    super("Browser provider cleanup was interrupted.");
    this.name = "StopInterruptedError";
  }
}

class OperationInterruptedError extends Error {
  constructor() {
    super("Browsey operation was aborted.");
    this.name = "OperationInterruptedError";
  }
}

function namedLinkTarget(argv) {
  if (argv[0] !== "find" || argv[1] !== "role" || argv[2] !== "link"
      || !["hover", "click", "focus"].includes(argv[3])) return null;
  const args = argv.slice(4).filter(token => token !== "--exact");
  if (args.length !== 2 || args[0] !== "--name" || !args[1].trim()) return null;
  return { role: "link", name: args[1], exact: argv.includes("--exact") };
}
