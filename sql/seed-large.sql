-- Large seed for EXPLAIN practice: enough rows that the planner stops defaulting to Seq Scan.
-- Replaces all catalog and booking data (including sql/seed.sql's fixed ids). Lookup tables are untouched.
--
--   venues 50 | screens 200 | seats 30,000 | events 5,000 | shows 4,000 | show_seats 600,000 | bookings 40,000
--
-- Shape the index drills rely on:
--   - About 40% of show_seats are held (about 28% booked), so status is selective.
--   - "Event 0001" is a hot event with about 200 shows (LATERAL + LIMIT listing plan).
--
-- Set-based only (INSERT ... SELECT FROM generate_series), so it runs in seconds.
-- setseed() makes random() repeat the same sequence, so every run produces the same data
-- (ids differ: uuidv7() has its own randomness). Before/after EXPLAIN numbers stay comparable.
BEGIN;

SELECT
  setseed(0.42);

TRUNCATE show_seats,
bookings,
shows,
seats,
screens,
events,
venues CASCADE;

-- 50 venues spread over 10 cities; about 10% have no address.
INSERT INTO
  venues (name, city, address)
SELECT
  'Venue ' || lpad(g::text, 2, '0'),
  (
    ARRAY[
      'Ahmedabad',
      'Mumbai',
      'Pune',
      'Delhi',
      'Bengaluru',
      'Chennai',
      'Kolkata',
      'Hyderabad',
      'Jaipur',
      'Surat'
    ]
  ) [1 + floor(random() * 10)::int],
  CASE
    WHEN random() < 0.1 THEN NULL
    ELSE g || ' Main Road'
  END
FROM
  generate_series(1, 50) AS g;

-- 4 screens per venue.
INSERT INTO
  screens (venue_id, name)
SELECT
  v.id,
  'Screen ' || n
FROM
  venues v
  CROSS JOIN generate_series(1, 4) AS n;

-- 10 rows (A..J) x 15 seats per screen. A-F standard, G-I premium, J recliner.
INSERT INTO
  seats (screen_id, row_label, seat_number, category)
SELECT
  sc.id,
  chr(64 + r),
  n,
  CASE
    WHEN r <= 6 THEN 'standard'
    WHEN r <= 9 THEN 'premium'
    ELSE 'recliner'
  END
FROM
  screens sc
  CROSS JOIN generate_series(1, 10) AS r
  CROSS JOIN generate_series(1, 15) AS n;

-- Titles are unique (events_title_lower_key), so they carry the number.
INSERT INTO
  events (
    title,
    description,
    category,
    duration_mins,
    language
  )
SELECT
  'Event ' || lpad(g::text, 4, '0'),
  'Generated event number ' || g || ' for query plan practice.',
  (
    ARRAY['concert', 'comedy', 'theatre', 'sports', 'movie']
  ) [1 + floor(random() * 5)::int],
  60 + floor(random() * 181)::int, -- 60..240 minutes
  (ARRAY['en', 'hi', 'gu', 'ta', 'mr']) [1 + floor(random() * 5)::int]
FROM
  generate_series(1, 5000) AS g;

-- 20 shows per screen. Slot k owns days 4k..4k+3 (Nov 2026 to Jan 2027), one show per slot,
-- starting 10:00-19:00 IST. Max duration is 240 min, so a show ends by 23:00 the same day
-- and never overlaps the next slot (shows_no_overlap).
-- 5% of shows go to the hot event (n = 1, "Event 0001"); the rest pick a random event,
-- so roughly half the events end up with no shows.
WITH
  -- MATERIALIZED: evaluate random() exactly once per slot row before the join.
  slots AS MATERIALIZED (
    SELECT
      sc.id AS screen_id,
      timestamptz '2026-11-01 10:00+05:30' + make_interval(
        days => k * 4 + floor(random() * 4)::int,
        hours => floor(random() * 10)::int
      ) AS starts_at,
      CASE
        WHEN random() < 0.05 THEN 1
        ELSE 1 + floor(random() * 5000)::int
      END AS event_n,
      (ARRAY[19900, 24900, 29900, 39900, 49900]) [1 + floor(random() * 5)::int] AS price_minor
    FROM
      screens sc
      CROSS JOIN generate_series(0, 19) AS k
  ),
  numbered_events AS (
    SELECT
      id,
      duration_mins,
      row_number() OVER (
        ORDER BY
          title
      ) AS n
    FROM
      events
  )
INSERT INTO
  shows (
    event_id,
    screen_id,
    starts_at,
    ends_at,
    price_minor
  )
SELECT
  e.id,
  sl.screen_id,
  sl.starts_at,
  sl.starts_at + make_interval(mins => e.duration_mins),
  sl.price_minor
FROM
  slots sl
  JOIN numbered_events e ON e.n = sl.event_n;

-- 10 bookings per show, one per row (A..J), each taking seats 1..4-8 of its row (average 6).
-- One row per booking means two bookings can never claim the same seat.
-- Kept in a temp table because show_seats needs the booking id, row and seat count,
-- and bookings doesn't store the row or count. The id is planned here so both inserts share it.
-- Status mix: 70% confirmed, 10% pending, 10% cancelled, 10% expired.
CREATE TEMP TABLE booking_plan ON
COMMIT
DROP AS
SELECT
  uuidv7() AS booking_id,
  s.id AS show_id,
  'customer-' || lpad((1 + floor(random() * 1000)::int)::text, 4, '0') AS customer_ref,
  (
    ARRAY[
      'confirmed',
      'confirmed',
      'confirmed',
      'confirmed',
      'confirmed',
      'confirmed',
      'confirmed',
      'pending',
      'cancelled',
      'expired'
    ]
  ) [1 + floor(random() * 10)::int] AS status,
  chr(64 + r) AS row_label,
  4 + floor(random() * 5)::int AS seat_count
FROM
  shows s
  CROSS JOIN generate_series(1, 10) AS r;

INSERT INTO
  bookings (id, show_id, customer_ref, status, total_minor)
SELECT
  bp.booking_id,
  bp.show_id,
  bp.customer_ref,
  bp.status,
  s.price_minor * bp.seat_count
FROM
  booking_plan bp
  JOIN shows s ON s.id = bp.show_id;

-- One row per seat per show (150 x 4,000). Seats of a confirmed booking are booked,
-- of a pending one reserved; cancelled and expired bookings leave their seats available.
INSERT INTO
  show_seats (show_id, seat_id, status, booking_id, held_until)
SELECT
  s.id,
  st.id,
  CASE bp.status
    WHEN 'confirmed' THEN 'booked'
    WHEN 'pending' THEN 'reserved'
    ELSE 'available'
  END,
  CASE
    WHEN bp.status IN ('confirmed', 'pending') THEN bp.booking_id
  END,
  CASE
    WHEN bp.status = 'pending' THEN now() + interval '15 minutes'
  END
FROM
  shows s
  JOIN seats st ON st.screen_id = s.screen_id
  LEFT JOIN booking_plan bp ON bp.show_id = s.id
  AND bp.row_label = st.row_label
  AND st.seat_number <= bp.seat_count;

COMMIT;

-- Fresh statistics so the planner's row estimates match the new data.
ANALYZE venues,
screens,
seats,
events,
shows,
show_seats,
bookings;
