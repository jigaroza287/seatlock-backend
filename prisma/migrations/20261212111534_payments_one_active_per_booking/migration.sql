-- At most one pending or succeeded payment per booking. Failed attempts don't count, so a
-- booking can be retried after a failure. Prisma can't model a partial index, so it lives here.
CREATE UNIQUE INDEX payments_booking_id_active_key ON payments (booking_id)
WHERE
  status IN ('pending', 'succeeded');
