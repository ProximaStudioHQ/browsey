export const STATUS = Object.freeze({
  SUCCEEDED: "succeeded",
  FAILED: "failed",
  BLOCKED: "blocked",
  STOPPED: "stopped",
});

export const STATUSES = Object.freeze(Object.values(STATUS));

export function isReceiptStatus(status) {
  return STATUSES.includes(status);
}
