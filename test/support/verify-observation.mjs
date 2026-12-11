// The fake attaches at session start just like a provider. Each marked step
// supplies a fixture window; snapshot(0) always includes all completed windows.
import { PAGE_INSTRUMENTATION } from "../../src/providers/page-instrumentation.mjs";

export function emptyWindow() {
  return {
    network: { watched: true, capture_window: "full", entries: [], failing: [] },
    console: { watched: true, capture_window: "full", entries: [], issues: [] },
  };
}

export function bindTestObservation(context, read = emptyWindow) {
  const windows = [];
  context[PAGE_INSTRUMENTATION].bind({
    mark: () => windows.length + 1,
    snapshot(since) {
      if (since) {
        const sample = read();
        const window = emptyWindow();
        for (const channel of ["network", "console"]) {
          window[channel] = { ...window[channel], ...sample[channel], watched: sample[channel]?.watched === true };
        }
        windows[since - 1] = window;
        return window;
      }
      const whole = emptyWindow();
      for (const name of ["network", "console"]) {
        const issues = name === "network" ? "failing" : "issues";
        const channel = whole[name];
        for (const window of windows) {
          channel.entries.push(...window[name].entries);
          channel[issues].push(...window[name][issues]);
          if (!window[name].watched || window[name].capture_window === "post-load") channel.watched = false;
        }
      }
      return whole;
    },
  });
}
