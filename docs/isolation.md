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

## Part 2: Stronger isolation levels

Same two terminals. These labs rerun the same races under `REPEATABLE READ` and `SERIALIZABLE`, and add a rule that spans more than one row.

**The rule:** a customer may hold at most 2 seats per show. Each transaction counts Alice's seats and books only if the count is below 2.

### Setup

```sql
-- Seat ids for A1, A2, A3 (they differ per database)
SELECT
  seat_number,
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
  AND seat_number IN (1, 2, 3)
ORDER BY
  seat_number;

-- Three bookings, all for Alice: <b1>, <b2>, <b3>
INSERT INTO
  bookings (show_id, customer_ref, total_minor)
VALUES
  (
    '01900000-0000-7000-8000-000000000401',
    'alice',
    0
  ),
  (
    '01900000-0000-7000-8000-000000000401',
    'alice',
    0
  ),
  (
    '01900000-0000-7000-8000-000000000401',
    'alice',
    0
  ) RETURNING id;

-- Alice already holds A1 (autocommit)
UPDATE show_seats
SET
  status = 'booked',
  booking_id = '<b1>'
WHERE
  show_id = '01900000-0000-7000-8000-000000000401'
  AND seat_id = '<A1>';

-- Count: seats Alice holds for this show
SELECT
  count(*)
FROM
  show_seats ss
  JOIN bookings b ON b.id = ss.booking_id
WHERE
  ss.show_id = '01900000-0000-7000-8000-000000000401'
  AND b.customer_ref = 'alice'
  AND ss.status IN ('reserved', 'booked');

-- Reset A2 and A3 between labs
UPDATE show_seats
SET
  status = 'available',
  booking_id = NULL,
  held_until = NULL
WHERE
  show_id = '01900000-0000-7000-8000-000000000401'
  AND seat_id IN ('<A2>', '<A3>');
```

After an error inside a transaction the prompt shows `seatlock=!#`: the transaction is aborted and every statement fails until `ROLLBACK;`.

## Lab 4: Lost update under Repeatable Read

Reset A2, then repeat Lab 2 on A2 (plain UPDATE, no status condition), with both transactions started by `BEGIN ISOLATION LEVEL REPEATABLE READ;`.

| Step | Terminal A          | Terminal B                                                               |
| ---- | ------------------- | ------------------------------------------------------------------------ |
| 1    | `BEGIN ...;` + Read |                                                                          |
| 2    |                     | `BEGIN ...;` + Read                                                      |
| 3    | Book A2 with `<b2>` |                                                                          |
| 4    |                     | Book A2 with `<b3>`: **hangs**                                           |
| 5    | `COMMIT;`           | B unblocks: `ERROR: could not serialize access due to concurrent update` |
| 6    |                     | Prompt `seatlock=!#`, then `ROLLBACK;`                                   |

**Saw:** B waited as in Lab 2, but instead of overwriting it failed with SQLSTATE `40001`. A2 keeps `<b2>`.

**Why:** Repeatable Read keeps one snapshot for the whole transaction, so when B finds the row changed by a transaction that committed after B's snapshot, it can't re-read the row and must abort instead.

**Bonus:** Lab 1 under `BEGIN ISOLATION LEVEL REPEATABLE READ;`. The second read returned the same answer as the first. The snapshot is taken at the first statement and held until `COMMIT`.

## Lab 5: Write skew under Repeatable Read

Reset A2 and A3 first.

| Step | Terminal A                                             | Terminal B                                    |
| ---- | ------------------------------------------------------ | --------------------------------------------- |
| 1    | `BEGIN ISOLATION LEVEL REPEATABLE READ;` + count → `1` |                                               |
| 2    |                                                        | Same + count → `1`                            |
| 3    | Book A2 with `<b2>`                                    |                                               |
| 4    |                                                        | Book A3 with `<b3>`: no wait, a different row |
| 5    | `COMMIT;`                                              | `COMMIT;`                                     |

**Saw:** both commits succeeded. Count afterwards: `3`. Each transaction followed the rule, and the rule is still broken.

**Why:** the two transactions wrote different rows, so there was no row lock and no write conflict to detect; each decided from a snapshot that didn't include the other's seat.

## Lab 6: Write skew under Serializable

Reset A2 and A3, then repeat Lab 5 with `BEGIN ISOLATION LEVEL SERIALIZABLE;` in both terminals.

| Step | Terminal A                                          | Terminal B                           |
| ---- | --------------------------------------------------- | ------------------------------------ |
| 1    | `BEGIN ISOLATION LEVEL SERIALIZABLE;` + count → `1` |                                      |
| 2    |                                                     | Same + count → `1`                   |
| 3    | Book A2 with `<b2>`                                 |                                      |
| 4    |                                                     | Book A3 with `<b3>`                  |
| 5    | `COMMIT;`                                           | `COMMIT;` → **`40001`**, rolled back |

**Saw:** both UPDATEs ran without waiting or errors. A committed. B failed at `COMMIT` with `ERROR: could not serialize access due to read/write dependencies among transactions` (SQLSTATE `40001`). A failed COMMIT ends the transaction itself, so no `ROLLBACK;` is needed. Count afterwards: `2`. The rule held.

**Why:** Serializable also tracks what each transaction read; each one read rows the other then changed, Postgres saw that no serial order could produce this result, and aborted one of them.

## Summary

| Level           | Anomalies seen in these labs                                                                 | Cost                                                                                                                                       |
| --------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Read Committed  | Non-repeatable read (Lab 1), lost update (Lab 2)                                             | Postgres default, no extra errors. The app must guard every write itself: conditional UPDATE (Lab 3) or row locks.                         |
| Repeatable Read | Write skew (Lab 5). Blocked: non-repeatable read (bonus), lost update became `40001` (Lab 4) | Concurrent writes to the same row fail with `40001`, so the app must catch it and retry the whole transaction.                             |
| Serializable    | None (Lab 6)                                                                                 | More `40001` failures, including some false positives, plus overhead for tracking reads. Every transaction must be retryable from scratch. |
