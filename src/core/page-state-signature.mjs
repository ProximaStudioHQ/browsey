// Fixed, value-safe browser expression used only to prove `page_changed`.
// It hashes structural and UI-state attributes in the page and returns only the
// digest. Text, form values, URLs, hrefs, and source attributes are excluded.
export const PAGE_STATE_SIGNATURE_EXPRESSION = `(() => {
  const attributes = [
    "id", "class", "role", "style", "aria-expanded", "aria-selected",
    "aria-checked", "aria-hidden", "aria-pressed", "aria-current", "data-state",
    "hidden", "open", "disabled", "checked", "selected"
  ];
  const all = document.querySelectorAll("*");
  const limit = Math.min(all.length, 5000);
  let hashA = 2166136261;
  let hashB = 3339675911;
  const mix = (value) => {
    const text = String(value);
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      hashA = Math.imul(hashA ^ code, 16777619);
      hashB = Math.imul(hashB ^ code, 2246822519);
    }
  };
  mix(all.length);
  const stride = Math.max(1, Math.ceil(all.length / Math.max(limit, 1)));
  for (let index = 0; index < all.length; index += stride) {
    const element = all[index];
    mix(element.tagName);
    for (const name of attributes) {
      if (element.hasAttribute(name)) {
        mix(name);
        mix(element.getAttribute(name));
      }
    }
  }
  const digest = (hashA >>> 0).toString(16).padStart(8, "0") +
    (hashB >>> 0).toString(16).padStart(8, "0");
  return "v1:" + all.length + ":" + digest;
})()`;
