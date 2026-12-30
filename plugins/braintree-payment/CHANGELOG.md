# Changelog

## 0.2.7

### Improvements

- Upgrade the Braintree Node SDK from `3.38.0` to `3.41.1` and `@types/braintree` to `3.4.6`. Customer and transaction ID strings used in lookups must contain only ASCII letters, digits, underscores, or hyphens.
- Accept `context.custom_fields` as an alias for `context.customFields` on sales.

### Fixes

- Reject unsuccessful or empty client tokens for both guest and customer checkout. Only valid tokens enter the customer cache.
- Omit missing shipping, billing, and line item fields so the SDK accepts sales without them.
- Match settlement webhooks to payment sessions using either `medusaPaymentSessionId` or `medusa_payment_session_id`.
- Forward Medusa idempotency keys on refunds and voids. Recognize a previously voided sale on a keyed full refund and avoid counting a replayed credit twice.
- Require a matching credit or a full-amount void for keyed imported refunds. Surface gateway errors with the sale ID and request key, including conflicts and unsettled partial refunds.
- Recognize Braintree validation code `91512` for unkeyed imports with `allowRefundOnRefunded` enabled. Reject mixed failures and plain exception messages.
- Confirm cancellations against the original Braintree transaction ID and accept an already voided sale without another void.

## 0.2.6

### Fixes

- With `disableVoidTransactions` enabled, a refund that matches the full sale amount still voids `authorized` and `submitted_for_settlement` transactions. Partial refunds of those statuses still throw.

## 0.2.5

### Fixes

- Keep the original Braintree sale on session `data.transaction` after each refund or void so sequential partial refunds still target that sale id. Gateway credits and voided records live only on `braintreeRefunds[]`.
- Include the transaction status on refund rejection errors (`cannot be refunded right now because it's in status …` and `cannot be refunded because it's in status …`) instead of logging status separately.

### Notes

- `0.2.4` on npm already includes these runtime fixes (published from #48 without changelog notes). Prefer `0.2.5` for the documented release.

## 0.2.2

### Fixes

- Keep refund/void history on `braintreeRefunds[]` (same key as 0.1.8). Read leftover `braintreeRefund` arrays from the brief `0.2.0-next` regression and migrate them onto `braintreeRefunds` on the next refund so both keys cannot drift.

### Notes

- Stable release of the former `0.2.0-next` prerelease. Prefer `0.2.2` (or later) over any `next` dist-tag install.

### Improvements

- Add `disableVoidTransactions` option: when enabled, refunds never void. Only `settled`/`settling` may be refunded; `authorized`/`submitted_for_settlement` throw `INVALID_DATA` with “cannot be refunded right now”; other statuses throw `NOT_FOUND` with “cannot be refunded” (late requirement for future partial order refunds and order edits).
- Move sandbox settle-before-refund from reading `process.env.TEST_FORCE_SETTLED` inside the provider to a `testForceSettled` option (wire `TEST_FORCE_SETTLED` in `medusa-config` if you still use the env var).

## 0.1.8

### Fixes

- Preserve the original Braintree transaction on refund/void instead of overwriting payment data with the refund or void transaction.
- Track refund/void history as `braintreeRefunds[]` (supports multiple partial refunds) instead of a single `braintreeRefund` field.
- Guard non-array `braintreeRefunds` values when appending to refund history.
- Include transaction status in the error when a refund is rejected for an unsupported status.

### Improvements

- Assign `init()` return value to `this.gateway` and tighten `validateOptions` typing with `keyof BraintreeOptions`.

## 0.1.5

### Fixes

- Format Braintree validation errors with a `BT:` prefix and optional attribute (e.g. `BT: amount: Refund amount is too large. (91517)`).
- Publish `.medusa/server/**/*` so Yarn 4 packages include built plugin files correctly.

### Improvements

- Remove dedicated `[Braintree refund]` JSON path tracing; refund debugging remains available via provider `logging` (`logDebug` / `logErrorDetail`).
- Bump Medusa peer dependencies to `2.15.2` and `braintree` to `^3.38.0`.
- Expand import-provider tests for processor declines and validation errors on void/refund.

## 0.1.2

### Fixes

- Surface Braintree processor decline / settlement decline details on refund and void failures via `throwOnBraintreeFailure` (including cases where `success` is true but status is declined).

### Improvements

- Enforce sandbox-only `TEST_FORCE_SETTLED` — settle-before-refund is ignored with a warning outside `environment: sandbox`.
- Tighten refund path typing (guard missing transaction id).

### Documentation

- Document `BRAINTREE_LOGGING`, sandbox requirement for `TEST_FORCE_SETTLED`, and upgrading notes for explicit logging configuration.
