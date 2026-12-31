# Single-use Telegram decisions

_Last updated: 2026-12-30 by an agent. Last checked: 2027-01-01 by Claude._

This optional route coordinates recipients that already verify signed decisions.
It cannot authorize a command. An unmodified recipient with a cached record
can still act independently. Keep production disabled until all recipients for
the target enforce the claim and the originating chat has been authenticated.

## Recipient contract

1. Look up the exact target and step. Verify the signed record locally with
   the pinned key and original request, scope, expiry and local risk checks.
   Respect refusals, native controls, ESTOP and any prior local use.
2. After these checks, immediately before acting, POST to
   `/api/approvals/claim` over HTTPS without redirects. Use the normal hub
   authentication plus `X-Approval-Claim-Key` from the recipient's secret store.
   Send a JSON object containing `id`, `sig`, `target` and `step` copied from
   the verified record. Never log request headers or approval contents.
3. Require HTTP 201, `claimed: true` and a matching ID. Check local gates and
   expiry again. Perform only the verified action, once. Any timeout, mismatch
   or other response stops execution. Reconcile an uncertain result through
   the original run. Never replay or turn a missing record into consent.

## Rollout

The Worker secret `APPROVAL_CLAIM_KEYS` maps exact target names to lowercase
SHA-256 hex digests of dedicated high-entropy recipient credentials. No entry
means no claim. Assign one recipient per target. Never reuse the shared hub
credential or a check-in key. Only private, typed, single-target and single-step
Telegram notary records are supported. Claims persist independently of withdrawal.

Before enabling a target, review its recipient, back up the Worker and settings,
and verify the recipient refuses a missing route. Test one disposable target,
one authenticated owner reply, one effect, a rejected replay and a separate
withdrawal with no effect. Verify the hub and Paperclip receipts. Disable the
target on failure and retain the claim history. Never roll a consumer back to
local-only execution with an outstanding decision.
