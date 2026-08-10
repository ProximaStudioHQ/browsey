export const LABEL = Object.freeze({
  TASK_SUCCEEDED: "task_succeeded",

  PROVIDER_FAILED: "provider_failed",
  CLEANUP_FAILED: "cleanup_failed",
  SESSION_EXPIRED: "session_expired",
  UNSUPPORTED_CAPABILITY: "unsupported_capability",
  RATE_LIMITED: "rate_limited",
  TIMEOUT: "timeout",
  UNKNOWN: "unknown",

  BRAIN_REQUIRED: "brain_required",
  BRAIN_REPLY_TRUNCATED: "brain_reply_truncated",

  VALIDATION_FAILED: "validation_failed",
  COMMAND_REJECTED: "command_rejected",
  NAVIGATION_FAILED: "navigation_failed",
  ACTION_FAILED: "action_failed",
  POSTCONDITION_FAILED: "postcondition_failed",
  PAGE_DRIFTED: "page_drifted",
  PROTOCOL_POLICY_VIOLATION: "protocol_policy_violation",
  EFFECT_UNCERTAIN: "effect_uncertain",
  TARGET_NOT_FOUND: "target_not_found",
  TARGET_AMBIGUOUS: "target_ambiguous",
  TARGET_NOT_ACTIONABLE: "target_not_actionable",
  OBSERVATION_FAILED: "observation_failed",
  TASK_FAILED: "task_failed",
  PROMPT_STEP_BUDGET_EXHAUSTED: "prompt_step_budget_exhausted",

  AUTH_REQUIRED: "auth_required",
  EMAIL_VERIFICATION_REQUIRED: "email_verification_required",
  MFA_REQUIRED: "mfa_required",
  CAPTCHA_REQUIRED: "captcha_required",
  HUMAN_REQUIRED: "human_required",
});

export const LABELS = Object.freeze(Object.values(LABEL));

export const CHALLENGE_LABELS = Object.freeze([
  LABEL.AUTH_REQUIRED,
  LABEL.EMAIL_VERIFICATION_REQUIRED,
  LABEL.MFA_REQUIRED,
  LABEL.CAPTCHA_REQUIRED,
  LABEL.HUMAN_REQUIRED,
]);

export function isCoreLabel(label) {
  return LABELS.includes(label);
}

export function isChallengeLabel(label) {
  return CHALLENGE_LABELS.includes(label);
}
