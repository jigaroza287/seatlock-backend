import { beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env.js';
import { prisma } from '../../src/db/prisma.js';
import { createBookingStrategy } from '../../src/modules/bookings/strategies/booking-strategy.factory.js';
import { eventInput } from '../../src/modules/events/__tests__/events.fixtures.js';
import { showService } from '../../src/modules/shows/shows.service.js';

// The naive strategy against a real database, one call at a time. Concurrent calls are the
// harness's job. HTTP is covered by the route tests, so this calls book() directly.

const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const missingId = '019a0000-0000-7000-8000-000000000999';
const priceMinor = 50_000;

// A small delay runs the setTimeout path without slowing the suite.
const strategy = createBookingStrategy('naive', { raceDelayMs: 50 });

// Parent rows are setup, not under test, so they go straight through Prisma.
// Each screen gets A1 to A3; ids come back in seat number order.
async function createScreenWithSeats(
  name: string
): Promise<{ screenId: string; seatIds: string[] }> {
  const venue = await prisma.venue.create({ data: { name: `Venue for ${name}`, city: 'Pune' } });
  const screen = await prisma.screen.create({ data: { name, venueId: venue.id } });
  await prisma.seat.createMany({
    data: [1, 2, 3].map((seatNumber) => ({
      screenId: screen.id,
      rowLabel: 'A',
      seatNumber,
      category: 'standard',
    })),
  });
  const seats = await prisma.seat.findMany({
    where: { screenId: screen.id },
    orderBy: { seatNumber: 'asc' },
  });
  return { screenId: screen.id, seatIds: seats.map((seat) => seat.id) };
}

// A show plus one available show_seats row per seat, as show create would write them.
async function createShowId(eventId: string, screenId: string, seatIds: string[]): Promise<string> {
  const show = await prisma.show.create({
    data: {
      eventId,
      screenId,
      startsAt: new Date('2026-12-01T14:30:00.000Z'),
      endsAt: new Date('2026-12-01T16:00:00.000Z'),
      priceMinor,
    },
  });
  await prisma.showSeat.createMany({
    data: seatIds.map((seatId) => ({ showId: show.id, seatId })),
  });
  return show.id;
}

describe('naive booking strategy integration', () => {
  let showId: string;
  let a1: string;
  let a2: string;
  let a3: string;

  function showSeat(seatId: string) {
    return prisma.showSeat.findUniqueOrThrow({ where: { showId_seatId: { showId, seatId } } });
  }

  beforeEach(async () => {
    const event = await prisma.event.create({ data: eventInput });
    const { screenId, seatIds } = await createScreenWithSeats('Screen 1');
    showId = await createShowId(event.id, screenId, seatIds);
    [a1 = '', a2 = '', a3 = ''] = seatIds;
  });

  it('saves a pending booking and reserves its seats', async () => {
    const created = await strategy.book(showId, [a1, a2], 'alice');

    expect(created).toEqual({
      id: expect.stringMatching(uuidV7) as string,
      showId,
      customerRef: 'alice',
      status: 'pending',
      totalMinor: priceMinor * 2,
      seatIds: [a1, a2],
      expiresAt: expect.any(String) as string,
      createdAt: expect.any(String) as string,
    });

    const row = await prisma.booking.findUniqueOrThrow({ where: { id: created.id } });
    expect(row).toMatchObject({
      showId,
      customerRef: 'alice',
      status: 'pending',
      totalMinor: priceMinor * 2,
    });

    for (const seatId of [a1, a2]) {
      const seat = await showSeat(seatId);
      expect(seat).toMatchObject({ status: 'reserved', bookingId: created.id });
      expect(seat.heldUntil?.toISOString()).toBe(created.expiresAt);
    }
    // Not requested, so untouched.
    await expect(showSeat(a3)).resolves.toMatchObject({
      status: 'available',
      bookingId: null,
      heldUntil: null,
    });
  });

  // created_at and held_until both use now(), which is fixed for the whole transaction.
  it('holds the seats for BOOKING_HOLD_MINUTES', async () => {
    const { createdAt, expiresAt } = await strategy.book(showId, [a1], 'alice');

    expect(Date.parse(expiresAt) - Date.parse(createdAt)).toBe(env.BOOKING_HOLD_MINUTES * 60_000);
  });

  it('makes the booked seats unavailable in the seat map', async () => {
    await strategy.book(showId, [a1, a2], 'alice');

    const seatMap = await showService.getSeatMap(showId);

    expect(seatMap.available).toBe(1);
    expect(seatMap.rows[0]?.seats.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: a1, status: 'unavailable' },
      { id: a2, status: 'unavailable' },
      { id: a3, status: 'available' },
    ]);
  });

  it('books a seat whose hold has expired', async () => {
    const expired = await prisma.booking.create({
      data: { showId, customerRef: 'bob', totalMinor: priceMinor },
    });
    await prisma.$executeRaw`
      UPDATE show_seats
      SET status = 'reserved', booking_id = ${expired.id}::uuid, held_until = now() - interval '1 minute'
      WHERE show_id = ${showId}::uuid AND seat_id = ${a1}::uuid
    `;

    const created = await strategy.book(showId, [a1], 'alice');

    await expect(showSeat(a1)).resolves.toMatchObject({
      status: 'reserved',
      bookingId: created.id,
    });
  });

  it('throws 404 and saves nothing when the show does not exist', async () => {
    await expect(strategy.book(missingId, [a1], 'alice')).rejects.toMatchObject({
      statusCode: 404,
      code: 'SHOW_NOT_FOUND',
      message: `Could not find any show with id: ${missingId}`,
    });
    await expect(prisma.booking.count()).resolves.toBe(0);
  });

  it('throws 400 listing a seat from another screen, and saves nothing', async () => {
    const other = await createScreenWithSeats('Screen 2');
    const [otherSeat = ''] = other.seatIds;

    await expect(strategy.book(showId, [a1, otherSeat], 'alice')).rejects.toMatchObject({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details: [{ field: 'seatIds', message: `Seats not on this show: ${otherSeat}` }],
    });
    await expect(prisma.booking.count()).resolves.toBe(0);
    await expect(showSeat(a1)).resolves.toMatchObject({ status: 'available', bookingId: null });
  });

  it('throws 409 listing the taken seat, and leaves the free seat in the request alone', async () => {
    const first = await strategy.book(showId, [a1], 'alice');

    await expect(strategy.book(showId, [a2, a1], 'bob')).rejects.toMatchObject({
      statusCode: 409,
      code: 'BOOKING_CONFLICT',
      message: `Seats not available: ${a1}`,
    });
    // All or nothing: no booking for bob, a2 still free, a1 still alice's.
    await expect(prisma.booking.count()).resolves.toBe(1);
    await expect(showSeat(a2)).resolves.toMatchObject({ status: 'available', bookingId: null });
    await expect(showSeat(a1)).resolves.toMatchObject({ status: 'reserved', bookingId: first.id });
  });
});
