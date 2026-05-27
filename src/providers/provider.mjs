import { LABEL } from "../core/labels.mjs";
import { createErrorReceipt } from "../core/receipts.mjs";

export const PROVIDER_ADAPTER_METHODS = Object.freeze([
  "capabilities",
  "start_session",
  "run_prompt",
  "run_command",
  "page_map",
  "stop_session",
]);

const RAW_PROVIDER_RECEIPT_KEYS = new Set([
  "raw",
  "rawProvider",
  "raw_provider",
  "providerResponse",
  "provider_response",
  "providerSession",
  "provider_session",
  "sdkResponse",
  "sdk_response",
  "firecrawl",
  "firecrawlSession",
  "firecrawl_session",
  "cdpUrl",
  "liveViewUrl",
  "interactiveLiveViewUrl",
  "expiresAt",
]);

export function assertProviderAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") {
    throw new TypeError("BrowseyClient requires a provider adapter.");
  }

  if (typeof adapter.name !== "string" || adapter.name.trim() === "") {
    throw new TypeError("Provider adapter is missing name.");
  }

  for (const method of PROVIDER_ADAPTER_METHODS) {
    if (typeof adapter?.[method] !== "function") {
      throw new TypeError(`Provider adapter is missing method: ${method}`);
    }
  }

  return adapter;
}

export function enforceProviderReceiptBoundary(operation, receipt, context = {}) {
  if (!isPlainObject(receipt)) {
    return createErrorReceipt(
      operation,
      LABEL.PROVIDER_FAILED,
      "Provider adapter returned an invalid receipt.",
      {},
      context,
    );
  }

  return stripRawProviderFields(receipt);
}

function stripRawProviderFields(value) {
  if (Array.isArray(value)) {
    return value.map((item) => stripRawProviderFields(item));
  }

  if (!isPlainObject(value)) {
    return value;
  }

  const entries = Object.entries(value)
    .filter(([key]) => !RAW_PROVIDER_RECEIPT_KEYS.has(key))
    .map(([key, item]) => [key, stripRawProviderFields(item)]);
  return Object.fromEntries(entries);
}

function isPlainObject(value) {
  return Boolean(value) && Object.getPrototypeOf(value) === Object.prototype;
}
