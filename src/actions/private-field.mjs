// Run in the page right after typing. Names can't tell which fields are
// private: they come in every language, and the page can change between the
// look and the typing. The live field can. Text in a cross-origin frame or a
// closed shadow root isn't seen.
const NO_PRIVATE_TEXT = "browsey:no-private-text";

export const PRIVATE_TEXT_EXPRESSION = `(() => {
  const isPrivate = (field) => field.type === "password" ||
    /password|one-time-code|(^|\\s)cc-/i.test(field.getAttribute("autocomplete") || "");
  const hasText = (root) => [...root.querySelectorAll("*")].some((node) =>
    (node.matches("input, select, textarea") && node.value !== "" && isPrivate(node)) ||
    (node.shadowRoot && hasText(node.shadowRoot)) ||
    (node.contentDocument && hasText(node.contentDocument)));
  return hasText(document) ? "browsey:private-text" : "${NO_PRIVATE_TEXT}";
})()`;

// Anything but a clear answer counts as private.
export function sawNoPrivateText(receipt) {
  return receipt?.ok === true &&
    String(receipt.output?.stdout ?? "").trim().replace(/^"|"$/g, "") === NO_PRIVATE_TEXT;
}
