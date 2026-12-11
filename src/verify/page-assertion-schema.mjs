// All selectors go through native querySelectorAll. This schema describes
// data, never source code or agent-browser command strings.
const FIELDS = {
  element_count: ["selector", "equals"], attribute_equals: ["selector", "attribute", "equals"],
  element_enabled: ["selector"], element_disabled: ["selector"], element_text: ["selector", "equals"],
  element_value: ["selector", "equals"], element_box: ["selector", "x", "y", "width", "height", "tolerance_px"],
  viewport_fit: [], hit_target: ["selector"], font_size_at_least: ["selector", "min_px"],
  computed_style: ["selector", "property", "equals"],
  in_viewport: ["selector"], no_overlap: ["selector", "other"], not_clipped: ["selector"],
  accessible_role: ["role", "name", "count"], accessible_label: ["label"], focused: ["selector"],
  accessibility: [], screenshot_matches: ["baseline", "threshold", "max_diff_ratio"],
};

export const PAGE_ASSERTION_KINDS = Object.freeze(Object.keys(FIELDS));
const coordinates = ["x", "y", "width", "height"];

export function validatePageAssertion(a) {
  const fields = a && Object.hasOwn(FIELDS, a.kind) && FIELDS[a.kind];
  const frameRead = ["element_count", "element_text", "element_value", "attribute_equals"].includes(a?.kind);
  if (!fields || Object.keys(a).some(key => key !== "kind" && !(frameRead && key === "frame") && !fields.includes(key))) {
    throw new TypeError("Unsupported page assertion or argument.");
  }
  function requireField(ok, name) {
    if (!ok) throw new TypeError("Invalid or missing " + a.kind + "." + name + ".");
  }
  for (const name of fields) {
    const v = a[name];
    if (["selector", "other", "role", "name", "label", "attribute", "baseline"].includes(name)) {
      requireField(typeof v === "string" && v.trim().length > 0 && v.length <= 256, name);
    }
  }
  if (a.frame !== undefined) requireField(typeof a.frame === "string" && a.frame.trim() && a.frame.length <= 256, "frame");
  for (const name of ["selector", "other", "frame"].filter(name => a[name] !== undefined)) {
    requireField(!/(^\s*(?:[\w:-]+=|\/\/))|>>/.test(a[name]), name);
  }
  if (fields.includes("equals")) {
    requireField(a.kind === "element_count" ? Number.isSafeInteger(a.equals) && a.equals >= 0
      : typeof a.equals === "string" && a.equals.length <= 4096, "equals");
  }
  if (a.kind === "font_size_at_least") requireField(Number.isFinite(a.min_px) && a.min_px > 0, "min_px");
  if (a.kind === "computed_style") {
    // Never read custom properties, generated content or resource URLs.
    requireField(["display", "visibility", "opacity", "position", "overflow-x", "overflow-y",
      "font-size", "font-weight", "line-height", "color", "background-color", "pointer-events",
      "transform", "flex-direction", "z-index"].includes(a.property), "property");
  }
  if (fields.includes("attribute")) requireField(/^[\w:-]+$/.test(a.attribute), "attribute");
  if (fields.includes("role")) requireField(/^[a-z][a-z0-9-]*$/.test(a.role), "role");
  if (a.count !== undefined) requireField(Number.isSafeInteger(a.count) && a.count >= 0, "count");
  if (a.kind === "element_box") {
    requireField(coordinates.some(key => Object.hasOwn(a, key)), "coordinates");
    for (const key of [...coordinates, "tolerance_px"]) {
      if (a[key] !== undefined) requireField(Number.isFinite(a[key]) && (["x", "y"].includes(key) || a[key] >= 0), key);
    }
  }
  if (a.kind === "screenshot_matches") {
    requireField(!/^(?:\/|[A-Za-z]:)|\\|\0/.test(a.baseline) && !a.baseline.split("/").includes("..") && a.baseline.endsWith(".png"), "baseline");
    for (const key of ["threshold", "max_diff_ratio"]) {
      if (a[key] !== undefined) requireField(Number.isFinite(a[key]) && a[key] >= 0 && a[key] <= 1, key);
    }
  }
  return a;
}
