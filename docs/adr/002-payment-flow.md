# ADR-002: Payment flow

- **Status:** Accepted
- **Date:** 2026-12-12
- **Migrations:** `prisma/migrations/20261212104833_payments`, `prisma/migrations/20261212111534_payments_one_active_per_booking`

## Context

A booking starts as `pending` and holds its seats until `held_until` (see [ADR-001](./001-booking-data-model.md)). Paying for it must move the booking to `confirmed` and its seats to `booked`.

Payments are mock only for now: the request picks the result (`succeed` or `fail`). A later milestone replaces the mock with an async provider that answers by webhook. That swap should only change the provider class, not the service, the repository or the API.

Three risks shape the design:

- The provider call is slow and can fail, while seat rows are the most contended rows in the system.
- Two payment requests for the same booking can arrive at once (double click, client retry).
- A succeeded payment next to an unconfirmed booking means money taken and no seats.

## Decision

### Two short transactions, the charge between them

`POST /api/bookings/:bookingId/payments` runs in three steps:

1. **Transaction 1:** lock the booking row (`SELECT ... FOR UPDATE`), check it is `pending` and its hold has not expired, insert a `pending` payment for `total_minor`. Commit.
2. **Charge:** call the provider, outside any transaction.
3. **Transaction 2:** write the provider's `status` and `provider_ref` to the payment. If it `succeeded`, in the same transaction, set the booking to `confirmed` and its seats to `booked` (`held_until = NULL`, `version + 1`).

Never hold a transaction open across a network call. A slow provider would keep the booking row locked and a pool connection busy for the whole call. Under load the pool runs dry and every other request waits, including catalog reads.

Step 3 keeps the payment update and the booking confirmation in one transaction, so a succeeded payment never sits next to a pending booking.

### One active payment per booking, enforced by the database

A partial unique index allows at most one `pending` or `succeeded` payment per booking:

```sql
CREATE UNIQUE INDEX payments_booking_id_active_key ON payments (booking_id)
WHERE
  status IN ('pending', 'succeeded');
```

Failed attempts are not in the index, so a booking can be paid again after a failure while the hold lasts. A second active payment raises `23505`, which maps to 409 `PAYMENT_CONFLICT`. This follows the project rule: rely on a constraint, never check-then-insert.

The `FOR UPDATE` lock and the index do different jobs:

- The **lock** makes the status and hold checks safe: they can't go stale between the check and the insert, because a second request for the same booking waits on the lock.
- The **index** is the final guard. Whatever the timing, the database refuses a second active payment.

Two concurrent requests for one booking end with one 201 and one 409. `test/integration/payments.int.test.ts` proves this.

### A provider interface that already fits an async provider

```ts
interface IPaymentProvider {
  readonly name: string;
  charge(amountMinor: number, outcome: PaymentOutcome): Promise<ChargeResult>;
}
```

- `charge` returns a `Promise` even for the mock, which answers at once.
- `ChargeResult.status` is the full `PaymentStatus`, including `pending`. An async provider returns `pending`, the booking stays `pending`, and a webhook completes it later.
- `name` is stored in `payments.provider`, so rows record which provider took them.
- `outcome` is a mock-only test hook. A real provider ignores it.

### `failed` is a 201, not a 4xx

The request succeeded: a payment attempt was recorded, and its `status` says how the charge went. The booking stays `pending`, so the client can try again.

### Columns

- `amount_minor` is copied from `bookings.total_minor`, never sent by the client. `payments_amount_minor_positive_check` requires `> 0`.
- `provider_ref` is `NULL` until the provider answers, then unique. Postgres `UNIQUE` allows any number of `NULL`s.
- `updated_at` uses Prisma's `@updatedAt` plus a database default. Unlike `bookings` and `show_seats`, payment writes go through the Prisma query API, so the client sets it on update.
- `payments_booking_id_fkey` is `ON DELETE RESTRICT`. Bookings are never deleted, and payments are the money trail.

## Rejected options

### One transaction around the whole flow

Simplest to write, and the provider call would roll back with everything else. Rejected because it holds the booking lock and a pool connection for the length of a network call, and a rollback can't undo a charge the provider already made.

### Check for an active payment in code, under the lock

Works while every write goes through this code path. Rejected because the project relies on constraints for uniqueness. A manual insert, a future code path or a missed lock would break a code-only check; the index can't be bypassed.

### Unique `booking_id` on `payments`

One payment row per booking, updated in place on retry. Rejected because it loses the history of failed attempts, which support and reconciliation need.

## Consequences

- **The hold can expire during the charge.** Transaction 1 checks the hold, but a slow provider could answer after `held_until`, by which time another booking may hold the seats. Not handled yet: the mock answers at once. A real provider needs a refund (or a hold extension before charging) for this case.
- **A provider error leaves a `pending` payment.** If `charge` throws, step 3 never runs. The payment stays `pending`, and the index blocks new attempts for that booking. The async provider milestone must mark it `failed` on error, or reconcile it from the webhook.
- **No idempotency key.** A client retry after a network timeout gets 409 if the first attempt is still active, but it can't fetch the first result. Real providers take an `Idempotency-Key` header for this.
- **A cancel can land between the two transactions.** Cancel locks the booking, then its seats, the same order as payment, so the two never deadlock. But a cancel that commits after transaction 1 and before transaction 2 leaves transaction 2 marking the payment `succeeded` while its booking and seat updates match no rows: money taken on a cancelled booking. Same class of gap as the hold expiring during the charge, with the same fix: transaction 2 checks that the booking update touched a row, and refunds if not.
- **Cancelling a confirmed booking does not refund.** The payment stays `succeeded`. A refund needs a provider call and a new payment status, which arrives with a real provider.
- **A booking with `total_minor = 0` can't be paid.** It hits `payments_amount_minor_positive_check` and returns 400. Free bookings need their own path if they become a feature.
