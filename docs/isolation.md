# Isolation labs: why a plain read-then-update double books

Three psql labs on Postgres' default isolation level, **Read Committed**. Two terminals, A and B, both connected to the dev database. They show how two concurrent bookings for the same seat can both succeed, and the one-condition change that stops it.

## Setup

Test seat: row A, seat 1 on the screen of show `01900000-0000-7000-8000-000000000401`.

```sql
-- Seat id
SELECT
  id
FROM
  seats
WHERE
  screen_id = (
    SELECT
      screen_id
    FROM
      shows
    WHERE
      id = '01900000-0000-7000-8000-000000000401'
  )
  AND row_label = 'A'
  AND seat_number = 1;

-- 01a1d62b-2cab-741c-afbc-162b630a49bf
-- Two dummy bookings, one per customer
INSERT INTO
  bookings (show_id, customer_ref, total_minor)
VALUES
  (
    '01900000-0000-7000-8000-000000000401',
    'alice',
    0
  ),
  ('01900000-0000-7000-8000-000000000401', 'bob', 0) RETURNING id;
```

The seat id `01a1d62b-2cab-741c-afbc-162b630a49bf` used below differs per database: seats get generated ids, so it changes after a reseed. Get yours with the query above.

Below, `<alice>` and `<bob>` stand for the two booking ids returned above.

Statements used in every lab:

```sql
-- Read
SELECT
  status,
  booking_id
FROM
  show_seats
WHERE
  show_id = '01900000-0000-7000-8000-000000000401'
  AND seat_id = '01a1d62b-2cab-741c-afbc-162b630a49bf';

-- Book
UPDATE show_seats
SET
  status = 'booked',
  booking_id = '<alice or bob>'
WHERE
  show_id = '01900000-0000-7000-8000-000000000401'
  AND seat_id = '01a1d62b-2cab-741c-afbc-162b630a49bf';

-- Reset between labs
UPDATE show_seats
SET
  status = 'available',
  booking_id = NULL,
  held_until = NULL
WHERE
  show_id = '01900000-0000-7000-8000-000000000401'
  AND seat_id = '01a1d62b-2cab-741c-afbc-162b630a49bf';
```

Inside a transaction the psql prompt changes from `seatlock=#` to `seatlock=*#`.

## Lab 1: Non-repeatable read

| Step | Terminal A         | Terminal B                                 |
| ---- | ------------------ | ------------------------------------------ |
| 1    | `BEGIN;` then Read |                                            |
| 2    |                    | Book with `<bob>` (no `BEGIN`, autocommit) |
| 3    | Read again         |                                            |
| 4    | `COMMIT;`          |                                            |

**Saw:** step 1 returned `available`, step 3 returned `booked`. Same query, same transaction, two answers.

**Why:** Read Committed takes a fresh snapshot for every statement, not one per transaction, so each SELECT sees whatever was committed just before it ran.

## Lab 2: Lost update (double booking)

Reset the seat first.

| Step | Terminal A          | Terminal B                   |
| ---- | ------------------- | ---------------------------- |
| 1    | `BEGIN;` then Read  |                              |
| 2    |                     | `BEGIN;` then Read           |
| 3    | Book with `<alice>` |                              |
| 4    |                     | Book with `<bob>`: **hangs** |
| 5    | `COMMIT;`           | B unblocks: `UPDATE 1`       |
| 6    |                     | `COMMIT;`                    |

**Saw:** both reads returned `available`, both UPDATEs reported `UPDATE 1`, both commits succeeded. A final Read shows `booking_id = <bob>`. Alice's booking was silently overwritten.

**Why:** B waited on A's row lock, then re-checked its WHERE against the committed row; the WHERE only matched ids, which still matched, so B overwrote A.

## Lab 3: Conditional update (the fix preview)

Reset the seat, then repeat Lab 2 with one extra condition on both UPDATEs:

```sql
UPDATE show_seats
SET
  status = 'booked',
  booking_id = '<alice or bob>'
WHERE
  show_id = '01900000-0000-7000-8000-000000000401'
  AND seat_id = '01a1d62b-2cab-741c-afbc-162b630a49bf'
  AND status = 'available';
```

| Step | Terminal A          | Terminal B                   |
| ---- | ------------------- | ---------------------------- |
| 1    | `BEGIN;` then Read  |                              |
| 2    |                     | `BEGIN;` then Read           |
| 3    | Book with `<alice>` |                              |
| 4    |                     | Book with `<bob>`: **hangs** |
| 5    | `COMMIT;`           | B unblocks: `UPDATE 0`       |
| 6    |                     | `COMMIT;`                    |

**Saw:** A got `UPDATE 1`, B got `UPDATE 0`. A final Read shows `booking_id = <alice>`. One winner, no overwrite.

**Why:** same wait and re-check as Lab 2, but the committed row now says `booked`, so `status = 'available'` fails and B updates nothing.

## What this means for the booking code

- A SELECT that says "available" is not a promise. Another transaction can take the seat between the read and the write.
- Put the precondition in the UPDATE's WHERE and check the affected row count. `0` means someone else won: return 409.
- Never decide in application code from an earlier read and then write unconditionally. That is Lab 2.
