import { LABEL } from "../../core/labels.mjs";

export class FirecrawlProviderError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "FirecrawlProviderError";
    this.status = options.status ?? null;
    this.label = options.label ?? labelForStatus(options.status);
    this.retry_hint = options.retry_hint ?? retryHintForLabel(this.label, options.status);
  }
}

export function normalizeFirecrawlError(error) {
  if (error instanceof FirecrawlProviderError) {
    return {
      label: error.label,
      message: messageForLabel(error.label, error.status),
      retry_hint: error.retry_hint,
    };
  }

  if (error?.name === "AbortError" || error?.code === "ABORT_ERR") {
    return {
      label: LABEL.TIMEOUT,
      message: "Firecrawl request timed out.",
      retry_hint: "Retry with a shorter task or larger timeout.",
    };
  }

  return {
    label: LABEL.PROVIDER_FAILED,
    message: "Firecrawl provider request failed.",
    retry_hint: "Retry later or switch providers when available.",
  };
}

export function labelForStatus(status) {
  if (status === 401 || status === 403) return LABEL.AUTH_REQUIRED;
  if (status === 404) return LABEL.SESSION_EXPIRED;
  if (status === 429) return LABEL.RATE_LIMITED;
  return LABEL.PROVIDER_FAILED;
}

function retryHintForLabel(label, status) {
  if (label === LABEL.AUTH_REQUIRED) return "Check Firecrawl provider credentials.";
  if (label === LABEL.SESSION_EXPIRED) return "Start a new browser session.";
  if (label === LABEL.RATE_LIMITED) return "Retry after the provider rate limit resets.";
  if (status === 402) return "Check provider account status.";
  if (status === 409) return "Retry after the profile is no longer in use.";
  return "Retry later or switch providers when available.";
}

function messageForLabel(label, status) {
  if (label === LABEL.AUTH_REQUIRED) return "Firecrawl authentication failed.";
  if (label === LABEL.SESSION_EXPIRED) return "Firecrawl session was not found or expired.";
  if (label === LABEL.RATE_LIMITED) return "Firecrawl rate limit was reached.";
  if (status === 402) return "Provider account needs attention.";
  if (status === 409) return "Firecrawl profile is already in use.";
  return "Firecrawl provider request failed.";
}
