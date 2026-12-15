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


// Use the resolved browser ref for geometry. Inferring identity again from
// visible text can attribute an aria-hidden lookalike's overlay to the target.
// Only report an obstruction if a single matching box is in the hit stack.
function coveredBy({ role, x, y, width, height }) {
  if (document.querySelector("iframe,frame")) return null;
  const stack = document.elementsFromPoint(Math.floor(x + width / 2), Math.floor(y + height / 2));
  if (stack.length < 2) return null;
  const selector = role === "button" ? 'button,[role="button"]' : 'a[href],[role="link"]';
  const matches = stack.filter(node => {
    if (!node.matches(selector)) return false;
    const rect = node.getBoundingClientRect();
    return rect.x === x && rect.y === y && rect.width === width && rect.height === height;
  });
  if (matches.length !== 1 || matches[0].contains(stack[0])) return null;
  const tag = stack[0].tagName;
  return ["BUTTON", "A", "P", "SPAN", "SECTION", "DIV", "BODY", "DIALOG", "HEADER", "NAV", "MAIN"].includes(tag)
    ? tag : "OTHER";
}

export async function clickObstruction(role, ref, execute) {
  if (!["button", "link"].includes(role) || !/^@e[0-9]+$/.test(ref)) return null;
  const box = await execute("agent-browser --json get box " + shellQuote(ref), "[read click target box]");
  if (box.killed || box.exit_code !== 0) return null;
  let result;
  try { result = JSON.parse(box.stdout); } catch { return null; }
  if (result?.success !== true) return null;
  const { x, y, width, height } = result.data ?? {};
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  const source = "(" + coveredBy.toString() + ")(" + JSON.stringify({ role, x, y, width, height }) + ")";
  const encoded = Buffer.from(source).toString("base64");
  const output = await execute("agent-browser --json eval -b " + shellQuote(encoded), "[check click center]");
  if (output.killed || output.exit_code !== 0) return null;
  let parsed;
  try { parsed = JSON.parse(output.stdout); } catch { return null; }
  const tag = parsed?.data?.result;
  return parsed?.success === true && typeof tag === "string" &&
    /^(BUTTON|A|P|SPAN|SECTION|DIV|BODY|DIALOG|HEADER|NAV|MAIN|OTHER)$/.test(tag) ? tag : null;
}
