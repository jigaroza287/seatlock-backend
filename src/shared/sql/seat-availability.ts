import { Prisma } from '../../generated/prisma/client.js';

// Whether a show seat can be picked: free, or reserved with an expired hold. Shared by the seat map,
// the event show listing and the booking strategies, so a seat the map shows as available is one a
// booking accepts. Expects show_seats aliased as ss.
// Wrapped in parentheses so `... AND ${isSeatAvailable}` can't bind to the first OR branch only.
export const isSeatAvailable = Prisma.sql`(
  ss.status = 'available' OR (ss.status = 'reserved' AND ss.held_until < now())
)`;
