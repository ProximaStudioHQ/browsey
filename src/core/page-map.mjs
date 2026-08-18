export const PAGE_MAP_DETAILS = Object.freeze(["standard", "structure"]);

export const PAGE_MAP_STRUCTURE_ROLES = Object.freeze([
  "alertdialog",
  "banner",
  "complementary",
  "contentinfo",
  "dialog",
  "form",
  "grid",
  "heading",
  "list",
  "main",
  "menu",
  "navigation",
  "region",
  "search",
  "table",
  "tree",
]);

export const PAGE_MAP_DRILLABLE_ROLES = Object.freeze(
  PAGE_MAP_STRUCTURE_ROLES.filter((role) => role !== "heading"),
);
