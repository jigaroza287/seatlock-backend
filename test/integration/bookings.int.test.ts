import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { prisma } from '../../src/db/prisma.js';
import type { Booking } from '../../src/modules/bookings/bookings.type.js';
import { eventInput } from '../../src/modules/events/__tests__/events.fixtures.js';
import type { SeatMap, Show } from '../../src/modules/shows/shows.type.js';

// Real app, real database, one request at a time. Concurrent requests are the harness's job.

const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const missingId = '019a0000-0000-7000-8000-000000000999';
const priceMinor = 50_000;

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

// Through the API, because show create is what fills show_seats.
async function createShowId(eventId: string, screenId: string): Promise<string> {
  const res = await request(app)
    .post('/api/shows')
    .send({ eventId, screenId, startsAt: '2026-12-01T14:30:00.000Z', priceMinor });
  expect(res.status).toBe(201);
  return (res.body as { data: Show }).data.id;
}

describe('bookings integration', () => {
  let showId: string;
  let a1: string;
  let a2: string;
  let a3: string;

  function book(seatIds: string[], customerRef = 'alice', targetShowId = showId) {
    return request(app).post(`/api/shows/${targetShowId}/bookings`).send({ seatIds, customerRef });
  }

  function showSeat(seatId: string) {
    return prisma.showSeat.findUniqueOrThrow({ where: { showId_seatId: { showId, seatId } } });
  }

  beforeEach(async () => {
    const event = await prisma.event.create({ data: eventInput });
    const { screenId, seatIds } = await createScreenWithSeats('Screen 1');
    showId = await createShowId(event.id, screenId);
    [a1 = '', a2 = '', a3 = ''] = seatIds;
  });

  describe('POST /api/shows/:showId/bookings', () => {
    it('saves a pending booking and reserves its seats', async () => {
      const res = await book([a1, a2]);

      expect(res.status).toBe(201);
      expect(res.headers['location']).toBeUndefined();
      const created = (res.body as { data: Booking }).data;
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
      const res = await book([a1]);

      expect(res.status).toBe(201);
      const { createdAt, expiresAt } = (res.body as { data: Booking }).data;
      expect(Date.parse(expiresAt) - Date.parse(createdAt)).toBe(env.BOOKING_HOLD_MINUTES * 60_000);
    });

    it('shows the booked seats as unavailable in the seat map', async () => {
      await book([a1, a2]);

      const res = await request(app).get(`/api/shows/${showId}/seats`);

      expect(res.status).toBe(200);
      const seatMap = (res.body as { data: SeatMap }).data;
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

      const res = await book([a1]);

      expect(res.status).toBe(201);
      const created = (res.body as { data: Booking }).data;
      await expect(showSeat(a1)).resolves.toMatchObject({
        status: 'reserved',
        bookingId: created.id,
      });
    });

    it('returns 404 and saves nothing when the show does not exist', async () => {
      const res = await book([a1], 'alice', missingId);

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({
        error: {
          code: 'SHOW_NOT_FOUND',
          message: `Could not find any show with id: ${missingId}`,
        },
      });
      await expect(prisma.booking.count()).resolves.toBe(0);
    });

    it('returns 400 listing a seat from another screen, and saves nothing', async () => {
      const other = await createScreenWithSeats('Screen 2');
      const [otherSeat = ''] = other.seatIds;

      const res = await book([a1, otherSeat]);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        error: {
          code: 'VALIDATION_ERROR',
          details: [{ field: 'seatIds', message: `Seats not on this show: ${otherSeat}` }],
        },
      });
      await expect(prisma.booking.count()).resolves.toBe(0);
      await expect(showSeat(a1)).resolves.toMatchObject({ status: 'available', bookingId: null });
    });

    it('returns 409 listing the taken seat, and leaves the free seat in the request alone', async () => {
      const first = await book([a1]);
      expect(first.status).toBe(201);
      const firstBooking = (first.body as { data: Booking }).data;

      const res = await book([a2, a1], 'bob');

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: { code: 'BOOKING_CONFLICT', message: `Seats not available: ${a1}` },
      });
      // All or nothing: no booking for bob, a2 still free, a1 still alice's.
      await expect(prisma.booking.count()).resolves.toBe(1);
      await expect(showSeat(a2)).resolves.toMatchObject({ status: 'available', bookingId: null });
      await expect(showSeat(a1)).resolves.toMatchObject({
        status: 'reserved',
        bookingId: firstBooking.id,
      });
    });
  });
});
