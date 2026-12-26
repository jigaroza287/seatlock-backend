# Postgres error codes to HTTP

How the repository layer turns Postgres errors into API errors. Every response uses the [error shape](./api-contract.md#error-shape).

## Seeing the code in psql

```sql
\set VERBOSITY verbose   -- show SQLSTATE and constraint name on every error
\errverbose              -- or: full detail of the last error only
```

In `pg`, the error object carries `code`, `constraint`, `table` and `detail`.

## Summary

| SQLSTATE | Name                        | When                                          | HTTP    | API code                |
| -------- | --------------------------- | --------------------------------------------- | ------- | ----------------------- |
| `23505`  | unique_violation            | Row already exists                            | **409** | `<ENTITY>_CONFLICT`     |
| `23503`  | foreign_key_violation       | Insert or update points to a missing parent   | **400** | `VALIDATION_ERROR`      |
| `23503`  | foreign_key_violation       | Same, parent id comes from the URL path       | **404** | `<PARENT>_NOT_FOUND`    |
| `23001`  | restrict_violation          | Delete blocked by `ON DELETE RESTRICT`        | **409** | `<ENTITY>_CONFLICT`     |
| `23P01`  | exclusion_violation         | Row overlaps another, e.g. two shows          | **409** | `<ENTITY>_CONFLICT`     |
| `23514`  | check_violation             | Value breaks a CHECK (Zod gap)                | **400** | `VALIDATION_ERROR`      |
| `23502`  | not_null_violation          | Required column missing (Zod gap)             | **400** | `VALIDATION_ERROR`      |
| `22P02`  | invalid_text_representation | Bad input for a type, e.g. `'abc'` as a uuid  | **400** | `VALIDATION_ERROR`      |
| `40P01`  | deadlock_detected           | Two transactions waited on each other's locks | **503** | `SERVICE_UNAVAILABLE`   |
| `40001`  | serialization_failure       | Lost a race at Serializable, retries used up  | **503** | `SERVICE_UNAVAILABLE`   |
| `P2028`  | (Prisma, not a SQLSTATE)    | No free connection, or transaction timed out  | **503** | `SERVICE_UNAVAILABLE`   |
| other    | anything else               | Unexpected                                    | **500** | `INTERNAL_SERVER_ERROR` |

## Rules

- **409 is a business conflict, 503 is a transient failure.** A 409 says the request can't succeed as things stand, e.g. the seat is taken. A 503 carries `Retry-After: 1` and says the same request may succeed if sent again.
- **Map by constraint name, not only by code.** The name decides the entity and the field in the message.
- **23503 only means "missing parent" here.** Every FK has an explicit `ON DELETE` rule, so a blocked delete returns `23001`, never `23503`. A new FK left at the default `NO ACTION` would break this: a blocked delete would return `23503` and map to 400 instead of 409.
- **Parent id in the URL path is a 404, not a 400.** For nested routes such as `POST /venues/:id/screens`, a missing venue is `VENUE_NOT_FOUND`. A missing id in the request body is a 400.
- **23514 and 23502 mean Zod missed something.** Return 400, log a warning, then fix the schema. Common cause: Zod `.min(1)` accepts `"   "` while the CHECK trims first. Use `.trim()` in Zod.
- **Never send `detail` to the client.** It holds row values, e.g. `Key (name, city)=(PVR, Pune)`. Log it with the request id.
- **Constraints the API can't reach map to 500.** Primary keys (ids come from `uuidv7()`), lookup-table constraints and lookup deletes. If one fires, it's a bug.

## By constraint

### 23505 unique_violation → 409

| Constraint                                  | Trigger                                             | API code           | Message                                                 |
| ------------------------------------------- | --------------------------------------------------- | ------------------ | ------------------------------------------------------- |
| `venues_name_city_key`                      | Same venue name in the same city                    | `VENUE_CONFLICT`   | A venue with this name already exists in this city      |
| `screens_venue_id_name_lower_key`           | Same screen name at the same venue                  | `SCREEN_CONFLICT`  | A screen with this name already exists at this venue    |
| `seats_screen_id_row_label_seat_number_key` | Same row and number on the same screen              | `SEAT_CONFLICT`    | This seat already exists on this screen                 |
| `events_title_lower_key`                    | Duplicate event title                               | `EVENT_CONFLICT`   | An event with this title already exists                 |
| `shows_screen_id_starts_at_key`             | Two shows on one screen at the same time            | `SHOW_CONFLICT`    | This screen already has a show at this time             |
| `payments_booking_id_active_key`            | Second pending or succeeded payment for one booking | `PAYMENT_CONFLICT` | This booking already has a pending or succeeded payment |
| `payments_provider_ref_key`                 | Duplicate provider reference (server-set; bug only) | `PAYMENT_CONFLICT` | Payment already exists                                  |
| `seat_categories_sort_order_key`            | Reference data only                                 | n/a                | 500                                                     |

`payments_booking_id_active_key` is a partial unique index: `payments (booking_id) WHERE status IN ('pending', 'succeeded')`. Failed payments don't count, so a booking can be paid again after a failure. The insert runs through the Prisma query API, so the hit arrives as `P2002`.

**Exception: seat layout.** `POST /api/screens/:screenId/seats/layout` inserts many seats in one statement, so a hit on `seats_screen_id_row_label_seat_number_key` can't say which seat clashed. The repository catches it with `isUniqueViolation()` before `toAppError` and returns `SEAT_CONFLICT` with the message `Some seats in this layout already exist on this screen`. The whole insert is rolled back.

### 23503 foreign_key_violation (insert or update) → 400

| Constraint             | Field      | Message                |
| ---------------------- | ---------- | ---------------------- |
| `seats_category_fkey`  | `category` | Unknown seat category  |
| `events_category_fkey` | `category` | Unknown event category |
| `shows_event_id_fkey`  | `eventId`  | Event does not exist   |
| `shows_screen_id_fkey` | `screenId` | Screen does not exist  |

Put the field in `details`, e.g. `[{ field: "eventId", message: "Event does not exist" }]`, so it matches the Zod error shape.

### 23503 foreign_key_violation (insert or update, parent id from the path) → 404

| Constraint              | Path param | API code           | Message               |
| ----------------------- | ---------- | ------------------ | --------------------- |
| `screens_venue_id_fkey` | `venueId`  | `VENUE_NOT_FOUND`  | Venue does not exist  |
| `seats_screen_id_fkey`  | `screenId` | `SCREEN_NOT_FOUND` | Screen does not exist |

These FKs only ever receive an id from the path, so the constraint name is enough to return 404. If one ever gets ids from both the path and a body, revisit this mapping.

### 23001 restrict_violation (delete) → 409

| Constraint                                    | Trigger                                 | API code          | Message                    |
| --------------------------------------------- | --------------------------------------- | ----------------- | -------------------------- |
| `screens_venue_id_fkey`                       | Delete a venue that has screens         | `VENUE_CONFLICT`  | Venue still has screens    |
| `shows_screen_id_fkey`                        | Delete a screen that has shows          | `SCREEN_CONFLICT` | Screen has scheduled shows |
| `shows_event_id_fkey`                         | Delete an event that has shows          | `EVENT_CONFLICT`  | Event has scheduled shows  |
| `show_seats_seat_id_fkey`                     | Delete a seat used by a show            | `SEAT_CONFLICT`   | Seat is used by a show     |
| `bookings_show_id_fkey`                       | Delete a show that has bookings         | `SHOW_CONFLICT`   | Show has bookings          |
| `show_seats_booking_id_fkey`                  | Delete a booking (never done; bug only) | n/a               | 500                        |
| `payments_booking_id_fkey`                    | Delete a booking (never done; bug only) | n/a               | 500                        |
| `seats_category_fkey`, `events_category_fkey` | Delete a lookup row                     | n/a               | 500                        |

`seats_screen_id_fkey` is `ON DELETE CASCADE`: deleting a screen removes its seats with no error. If the screen has shows, `shows_screen_id_fkey` blocks the whole delete first.

`show_seats_show_id_fkey` is `ON DELETE CASCADE`: deleting a show with no bookings removes its `show_seats` rows. If the show has bookings, `bookings_show_id_fkey` blocks the whole delete first.

Show create writes `show_seats`, so `show_seats_seat_id_fkey` fires on deleting a seat of a screen that has shows. `POST /api/shows/:showId/bookings` writes `bookings`, so `bookings_show_id_fkey` fires on deleting a show that has bookings. Its message is not in `RESTRICT_MESSAGES` yet, so today the response is the generic `Show is still referenced`, not the `Show has bookings` above.

### 23P01 exclusion_violation → 409

| Constraint         | Trigger                                                    | API code         | Message                            |
| ------------------ | ---------------------------------------------------------- | ---------------- | ---------------------------------- |
| `shows_no_overlap` | Show create or `startsAt` update overlaps another show     | `SHOW_CONFLICT`  | Shows on this screen would overlap |
| `shows_no_overlap` | Event `durationMins` update makes two of its shows overlap | `EVENT_CONFLICT` | Shows on this screen would overlap |

`shows_no_overlap` is `EXCLUDE USING gist (screen_id WITH =, tstzrange(starts_at, ends_at) WITH &&)`. The range is half-open, so back-to-back shows pass. Two shows with the same `startsAt` can hit `shows_screen_id_starts_at_key` (23505) instead; both return 409.

**Prisma code depends on the query type.** Through the query API (`show.create`, `show.update`), 23P01 has no Prisma code and arrives as `P2039`. Through raw SQL (`$executeRaw`, `$queryRaw`), Prisma wraps every database error in `P2010`. `toAppError` maps 23P01 under both. Any other `P2010` stays a 500, except a [transient failure](#transient-failures--503).

The adapter gives no `constraint` field for 23P01, so the name is read from the message, as for 23514.

### Transient failures → 503

Not constraints. The transaction was rolled back and nothing was saved, so the client can send the request again. The response has code `SERVICE_UNAVAILABLE`, the header `Retry-After: 1` and the message `Service is busy, please try again`.

| Code    | Cause                                                                                       | Retried by the server       |
| ------- | ------------------------------------------------------------------------------------------- | --------------------------- |
| `40P01` | Two transactions each hold a row the other needs, so Postgres rolls one back                | `serializable` booking only |
| `40001` | At Serializable, the transaction can't be ordered safely with one that ran at the same time | `serializable` booking only |
| `P2028` | The pool had no free connection in time, or the transaction ran past its timeout            | No                          |

**Retries.** The `serializable` booking strategy runs the whole transaction again, up to 3 times, with a random 10 to 50 ms wait before each retry. A client sees a 503 only when the last attempt fails too. The other strategies don't retry.

**Deadlocks.** Rows are locked in `seat_id` order to avoid them. The `optimistic` booking strategy can't fully guarantee that order inside its single `UPDATE`, so this mapping is its backstop.

**`40001` and `40P01` arrive in three shapes.** Raw SQL gives `P2010` and the query API gives `P2034`. A failed `COMMIT` is not wrapped by Prisma: the adapter's own `DriverAdapterError` is thrown, with the SQLSTATE in `cause.originalCode`. `isRetryable()` checks the SQLSTATE, so it covers all three.

### 23514 check_violation → 400

| Constraint                                      | Rule                                 | Field          |
| ----------------------------------------------- | ------------------------------------ | -------------- |
| `venues_name_length_check`                      | Trimmed name 1 to 100 chars          | `name`         |
| `venues_city_length_check`                      | Trimmed city 1 to 100 chars          | `city`         |
| `venues_address_length_check`                   | Trimmed address 1 to 500 chars       | `address`      |
| `screens_name_length_check`                     | Trimmed name 1 to 100 chars          | `name`         |
| `seats_row_label_not_empty_check`               | Trimmed row label not empty          | `rowLabel`     |
| `seats_row_label_uppercase_check`               | `row_label = upper(row_label)`       | `rowLabel`     |
| `seats_seat_number_range_check`                 | `seat_number` 1 to 100               | `seatNumber`   |
| `events_title_length_check`                     | Trimmed title 1 to 100 chars         | `title`        |
| `events_description_length_check`               | Trimmed description 20 to 2000 chars | `description`  |
| `events_duration_mins_range_check`              | `duration_mins` 1 to 1440            | `durationMins` |
| `events_language_length_check`                  | Trimmed language exactly 2 chars     | `language`     |
| `shows_price_minor_non_negative_check`          | `price_minor >= 0`                   | `priceMinor`   |
| `seat_categories_sort_order_non_negative_check` | Reference data only                  | 500            |

**Booking tables: server-set columns → 500.** The client never sends these values, so a hit is a bug, not a Zod gap. Booking writes use raw SQL, so the error arrives as `P2010`, which `toAppError` leaves as a 500.

| Constraint                                | Rule                                                                                                             |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `bookings_status_check`                   | `status` is `pending`, `confirmed`, `cancelled` or `expired`                                                     |
| `bookings_total_minor_non_negative_check` | `total_minor >= 0`                                                                                               |
| `show_seats_status_check`                 | `status` is `available`, `reserved` or `booked`                                                                  |
| `show_seats_version_non_negative_check`   | `version >= 0`                                                                                                   |
| `show_seats_state_check`                  | `available`: no `booking_id`, no `held_until`; `reserved`: both set; `booked`: `booking_id` set, no `held_until` |

**Payments table: server-set columns → 400.** The client only sends `outcome`; the server sets `amount_minor` (from the booking's `total_minor`) and `status` (from the provider). A hit is a bug, but payment writes use the Prisma query API, so 23514 arrives as `P2039` and `toAppError` returns 400 `VALIDATION_ERROR` with no `details`, plus a Zod-gap warning in the log.

| Constraint                             | Rule                                           | Reachable                                                    |
| -------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------ |
| `payments_amount_minor_positive_check` | `amount_minor > 0`                             | Paying a booking with `total_minor = 0` (a show priced at 0) |
| `payments_status_check`                | `status` is `pending`, `succeeded` or `failed` | No: `PaymentStatus` limits it                                |

### 23502 not_null_violation and 22P02 invalid_text_representation → 400

No named constraint. Use the `column` field from the error for `details`. Both mean Zod let bad input through.
