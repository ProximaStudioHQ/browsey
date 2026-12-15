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


// Before a typed click, check an unambiguous native button or link again at
// its viewport center. The semantic name comes from the fresh enumeration.
// The browser may return only a fixed tag category, never text or selectors.
function coveredBy({ role, name }) {
  if (document.querySelector("iframe")) return null;
  const normalize = s => s?.trim().replace(/\s+/g, " ");
  const selector = role === "button" ? 'button,[role="button"]' : 'a[href],[role="link"]';
  const targets = Array.from(document.querySelectorAll(selector)).filter(el =>
    !el.hasAttribute("aria-labelledby") &&
    normalize(el.getAttribute("aria-label") || el.innerText) === normalize(name));
  if (targets.length !== 1) return null;
  const [target] = targets;
  const r = target.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  const x = Math.floor(r.left + r.width / 2), y = Math.floor(r.top + r.height / 2);
  const hit = document.elementFromPoint(x, y);
  if (!hit || target.contains(hit)) return null;
  return ["BUTTON", "A", "P", "SPAN", "SECTION", "DIV", "BODY", "DIALOG", "HEADER", "NAV", "MAIN"].includes(hit.tagName)
    ? hit.tagName : "OTHER";
}

export async function clickObstruction(target, execute) {
  if (!["button", "link"].includes(target?.role) || !target.name || target.name.length > 250) return null;
  const source = "(" + coveredBy.toString() + ")(" + JSON.stringify({ role: target.role, name: target.name }) + ")";
  const encoded = Buffer.from(source).toString("base64");
  const output = await execute("agent-browser --json eval -b " + shellQuote(encoded), "[check click center]");
  if (output.killed || output.exit_code !== 0) return null;
  let parsed;
  try { parsed = JSON.parse(output.stdout); } catch { return null; }
  const tag = parsed?.data?.result;
  return parsed?.success === true && typeof tag === "string" &&
    /^(BUTTON|A|P|SPAN|SECTION|DIV|BODY|DIALOG|HEADER|NAV|MAIN|OTHER)$/.test(tag) ? tag : null;
}
