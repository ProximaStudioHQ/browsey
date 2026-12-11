import { shellQuote } from "../agent-browser-commands.mjs";

// Agent Browser keeps the coordinates of "mouse move" separately from hover.
// Read only a unique, unobstructed center. A hostile page can influence the
// numbers but cannot supply command tokens, JavaScript or shell arguments.
function visibleCenter(selector) {
  const matches = document.querySelectorAll(selector);
  if (matches.length !== 1) return null;
  const element = matches[0];
  const rect = element.getBoundingClientRect();
  const x = Math.floor(rect.left + rect.width / 2);
  const y = Math.floor(rect.top + rect.height / 2);
  return rect.width && rect.height && element.contains(document.elementFromPoint(x, y)) ? [x, y] : null;
}

export async function positionForPress(selector, execute) {
  const source = "(" + visibleCenter.toString() + ")(" + JSON.stringify(selector) + ")";
  const encoded = Buffer.from(source).toString("base64");
  const output = await execute("agent-browser --json eval -b " + shellQuote(encoded), "[read pointer target]");
  if (output.killed || output.exit_code !== 0) return false;
  let parsed;
  try { parsed = JSON.parse(output.stdout); } catch { return false; }
  const point = parsed?.data?.result;
  if (parsed?.success !== true || !Array.isArray(point) || point.length !== 2 ||
      !point.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 10000)) return false;
  const moved = await execute("agent-browser mouse move " + point.join(" "), "[position pointer]");
  return !moved.killed && moved.exit_code === 0;
}
