// In-process provider hook. The runner supplies it in operation context and the
// adapter attaches on about:blank. A JSON command cannot name this symbol or
// acquire the CDP endpoint. Providers can instead bind an equivalent event source.
export const PAGE_INSTRUMENTATION = Symbol("browsey.page-instrumentation");
