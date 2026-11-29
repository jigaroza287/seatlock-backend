import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../../src/app.js';
import { prisma } from '../../src/db/prisma.js';
import { eventInput } from '../../src/modules/events/__tests__/events.fixtures.js';
import type {
  CreateShowInput,
  SeatMap,
  Show,
  ShowListingRow,
} from '../../src/modules/shows/shows.type.js';
import { createQueryCounter } from './query-counter.js';

// Real app, real database. Covers what the mocked route tests can't: constraints, queries, persistence.

const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const missingId = '019a0000-0000-7000-8000-000000000999';

// Once per file: Prisma's $on has no "off". Tests reset it after their setup, right before the request.
const queryCounter = createQueryCounter();

// Parent rows are setup, not under test, so they go straight through Prisma.
async function createEventId(title = eventInput.title): Promise<string> {
  const row = await prisma.event.create({ data: { ...eventInput, title } });
  return row.id;
}

async function createEmptyScreenId(name = 'Screen 1'): Promise<string> {
  const venue = await prisma.venue.create({ data: { name: `Venue for ${name}`, city: 'Pune' } });
  const row = await prisma.screen.create({ data: { name, venueId: venue.id } });
  return row.id;
}

// Show create needs seats to copy into show_seats, so every screen gets A1 to A3.
async function createScreenId(name = 'Screen 1'): Promise<string> {
  const screenId = await createEmptyScreenId(name);
  await prisma.seat.createMany({
    data: [1, 2, 3].map((seatNumber) => ({
      screenId,
      rowLabel: 'A',
      seatNumber,
      category: 'standard',
    })),
  });
  return screenId;
}

function startTimesOf(body: unknown): string[] {
  return (body as { data: Show[] }).data.map((show) => show.startsAt);
}

describe('shows integration', () => {
  let eventId: string;
  let screenId: string;
  let input: CreateShowInput;

  async function createShow(overrides: Partial<CreateShowInput> = {}): Promise<Show> {
    const res = await request(app)
      .post('/api/shows')
      .send({ ...input, ...overrides });
    expect(res.status).toBe(201);
    return (res.body as { data: Show }).data;
  }

  beforeEach(async () => {
    eventId = await createEventId();
    screenId = await createScreenId();
    input = { eventId, screenId, startsAt: '2026-12-01T14:30:00.000Z', priceMinor: 50_000 };
  });

  describe('POST /api/shows', () => {
    it('saves the show with a database-generated id, readable via Location', async () => {
      const res = await request(app).post('/api/shows').send(input);

      expect(res.status).toBe(201);
      const created = (res.body as { data: Show }).data;
      // endsAt = startsAt + the event's 90 minutes.
      expect(created).toEqual({
        id: expect.stringMatching(uuidV7) as string,
        ...input,
        endsAt: '2026-12-01T16:00:00.000Z',
      });
      expect(res.headers['location']).toBe(`/api/shows/${created.id}`);

      const fetched = await request(app).get(`/api/shows/${created.id}`);
      expect(fetched.status).toBe(200);
      expect(fetched.body).toEqual({ data: created });
    });

    it('creates one available show seat per seat on the screen', async () => {
      const created = await createShow();

      const seatIds = await prisma.seat.findMany({ where: { screenId }, select: { id: true } });
      const showSeats = await prisma.showSeat.findMany({ where: { showId: created.id } });
      expect(showSeats).toHaveLength(seatIds.length);
      expect(showSeats.map((row) => row.seatId).sort()).toEqual(
        seatIds.map((seat) => seat.id).sort()
      );
      for (const row of showSeats) {
        expect(row).toMatchObject({ status: 'available', bookingId: null, heldUntil: null });
      }
    });

    // The show insert runs before the seat check, so 0 shows proves the transaction rolled back.
    it('returns 409 and saves no show when the screen has no seats', async () => {
      const emptyScreenId = await createEmptyScreenId('Screen 2');

      const res = await request(app)
        .post('/api/shows')
        .send({ ...input, screenId: emptyScreenId });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: { code: 'SHOW_CONFLICT', message: 'Screen has no seats' },
      });
      expect(await prisma.show.count({ where: { screenId: emptyScreenId } })).toBe(0);
    });

    it('returns startsAt in UTC when sent with an offset', async () => {
      const created = await createShow({ startsAt: '2026-12-01T20:00:00+05:30' });

      expect(created.startsAt).toBe('2026-12-01T14:30:00.000Z');
    });

    it.each([
      { field: 'eventId', message: 'Event does not exist' },
      { field: 'screenId', message: 'Screen does not exist' },
    ] as const)(
      'returns 400 with the field when $field does not exist',
      async ({ field, message }) => {
        const res = await request(app)
          .post('/api/shows')
          .send({ ...input, [field]: missingId });

        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({
          error: { code: 'VALIDATION_ERROR', details: [{ field, message }] },
        });
      }
    );

    // shows_screen_id_starts_at_key compares instants, so a different offset is the same time.
    it('returns 409 when the screen has a show at the same instant in another offset', async () => {
      await createShow();

      const res = await request(app)
        .post('/api/shows')
        .send({ ...input, startsAt: '2026-12-01T20:00:00+05:30' });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: { code: 'SHOW_CONFLICT', message: 'This screen already has a show at this time' },
      });
    });

    it('allows the same time on another screen', async () => {
      await createShow();
      const otherScreenId = await createScreenId('Screen 2');

      const res = await request(app)
        .post('/api/shows')
        .send({ ...input, screenId: otherScreenId });

      expect(res.status).toBe(201);
    });

    // The existing show runs 14:30 to 16:00 (90 min event). shows_no_overlap raises 23P01.
    it.each([
      { reason: 'starts during it', startsAt: '2026-12-01T15:00:00Z' },
      { reason: 'ends during it', startsAt: '2026-12-01T13:30:00Z' },
    ])('returns 409 when the new show $reason', async ({ startsAt }) => {
      await createShow();

      const res = await request(app)
        .post('/api/shows')
        .send({ ...input, startsAt });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: { code: 'SHOW_CONFLICT', message: 'Shows on this screen would overlap' },
      });
    });

    // [startsAt, endsAt) is half-open, so touching ends don't overlap.
    it.each([
      { reason: 'starts exactly when it ends', startsAt: '2026-12-01T16:00:00Z' },
      { reason: 'ends exactly when it starts', startsAt: '2026-12-01T13:00:00Z' },
    ])('allows a back-to-back show that $reason', async ({ startsAt }) => {
      await createShow();

      const res = await request(app)
        .post('/api/shows')
        .send({ ...input, startsAt });

      expect(res.status).toBe(201);
    });

    // Both requests run at once, so neither can see the other's row before inserting.
    // Only shows_no_overlap can stop the second one.
    it('lets exactly one of two parallel overlapping creates win', async () => {
      const [first, second] = await Promise.all([
        request(app).post('/api/shows').send(input),
        request(app)
          .post('/api/shows')
          .send({ ...input, startsAt: '2026-12-01T15:00:00Z' }),
      ]);

      expect([first.status, second.status].sort((a, b) => a - b)).toEqual([201, 409]);
      expect(await prisma.show.count({ where: { screenId } })).toBe(1);
    });
  });

  describe('GET /api/shows', () => {
    let otherEventId: string;
    let otherScreenId: string;

    // Two shows on one IST day, one the day before, and one at 18:00 on another screen and event.
    // Shows on one screen can't overlap: the 22:30 IST show ends (90 min) exactly at midnight.
    beforeEach(async () => {
      otherEventId = await createEventId('Rock concert');
      otherScreenId = await createScreenId('Screen 2');
      await createShow({ startsAt: '2026-11-20T12:30:00Z' }); // 18:00 IST, Nov 20
      await createShow({ startsAt: '2026-11-19T18:30:00Z' }); // 00:00 IST, Nov 20
      await createShow({ startsAt: '2026-11-19T17:00:00Z' }); // 22:30 IST, Nov 19
      await createShow({
        eventId: otherEventId,
        screenId: otherScreenId,
        startsAt: '2026-11-20T12:30:00Z',
      });
    });

    it('returns all shows ordered by startsAt with the total', async () => {
      const res = await request(app).get('/api/shows');

      expect(res.status).toBe(200);
      expect(startTimesOf(res.body)).toEqual([
        '2026-11-19T17:00:00.000Z',
        '2026-11-19T18:30:00.000Z',
        '2026-11-20T12:30:00.000Z',
        '2026-11-20T12:30:00.000Z',
      ]);
      expect(res.body).toMatchObject({ pagination: { limit: 20, offset: 0, total: 4 } });
    });

    it('breaks startsAt ties by id', async () => {
      const res = await request(app).get('/api/shows?offset=2');

      const ids = (res.body as { data: Show[] }).data.map((show) => show.id);
      expect(ids).toEqual([...ids].sort());
    });

    it('filters by eventId', async () => {
      const res = await request(app).get(`/api/shows?eventId=${otherEventId}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        data: [{ eventId: otherEventId }],
        pagination: { total: 1 },
      });
    });

    it('filters by screenId', async () => {
      const res = await request(app).get(`/api/shows?screenId=${otherScreenId}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        data: [{ screenId: otherScreenId }],
        pagination: { total: 1 },
      });
    });

    it('returns an empty list for an eventId with no shows', async () => {
      const res = await request(app).get(`/api/shows?eventId=${missingId}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: [], pagination: { limit: 20, offset: 0, total: 0 } });
    });

    // Half-open range: local midnight is included, the next local midnight is not.
    it('returns the shows of one day in the given offset', async () => {
      const res = await request(app).get(
        `/api/shows?screenId=${screenId}&from=2026-11-20T00:00:00%2B05:30&to=2026-11-21T00:00:00%2B05:30`
      );

      expect(res.status).toBe(200);
      expect(startTimesOf(res.body)).toEqual([
        '2026-11-19T18:30:00.000Z',
        '2026-11-20T12:30:00.000Z',
      ]);
      expect(res.body).toMatchObject({ pagination: { total: 2 } });
    });

    it('excludes a show that starts exactly at to', async () => {
      const res = await request(app).get(`/api/shows?screenId=${screenId}&to=2026-11-19T18:30:00Z`);

      expect(startTimesOf(res.body)).toEqual(['2026-11-19T17:00:00.000Z']);
    });

    it('pages with limit and offset while total counts every match', async () => {
      const res = await request(app).get('/api/shows?limit=1&offset=1');

      expect(res.status).toBe(200);
      expect(startTimesOf(res.body)).toEqual(['2026-11-19T18:30:00.000Z']);
      expect(res.body).toMatchObject({ pagination: { limit: 1, offset: 1, total: 4 } });
    });
  });

  describe('PATCH /api/shows/:id', () => {
    it('saves the change', async () => {
      const created = await createShow();

      const res = await request(app)
        .patch(`/api/shows/${created.id}`)
        .send({ startsAt: '2026-12-01T23:00:00+05:30', priceMinor: 0 });

      // endsAt moves with startsAt.
      const expected = {
        ...created,
        startsAt: '2026-12-01T17:30:00.000Z',
        endsAt: '2026-12-01T19:00:00.000Z',
        priceMinor: 0,
      };
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: expected });

      const fetched = await request(app).get(`/api/shows/${created.id}`);
      expect(fetched.body).toEqual({ data: expected });
    });

    it('returns 404 when the show does not exist', async () => {
      const res = await request(app).patch(`/api/shows/${missingId}`).send({ priceMinor: 0 });

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'SHOW_NOT_FOUND' } });
    });

    // A missing row matches no UPDATE, so the unique constraint is never checked.
    it('returns 404 before 409 when the show does not exist', async () => {
      await createShow();

      const res = await request(app)
        .patch(`/api/shows/${missingId}`)
        .send({ startsAt: input.startsAt });

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'SHOW_NOT_FOUND' } });
    });

    it('returns 409 when moving into an overlapping time on the same screen', async () => {
      await createShow();
      const other = await createShow({ startsAt: '2026-12-01T18:00:00Z' });

      const res = await request(app)
        .patch(`/api/shows/${other.id}`)
        .send({ startsAt: '2026-12-01T15:00:00Z' });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: { code: 'SHOW_CONFLICT', message: 'Shows on this screen would overlap' },
      });
    });

    // The new range overlaps the show's own old range; the constraint only compares other rows.
    it('allows moving a show by less than its duration', async () => {
      const created = await createShow();

      const res = await request(app)
        .patch(`/api/shows/${created.id}`)
        .send({ startsAt: '2026-12-01T15:00:00Z' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        data: { startsAt: '2026-12-01T15:00:00.000Z', endsAt: '2026-12-01T16:30:00.000Z' },
      });
    });

    it('keeps startsAt and endsAt when only priceMinor changes', async () => {
      const created = await createShow();

      const res = await request(app).patch(`/api/shows/${created.id}`).send({ priceMinor: 0 });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: { ...created, priceMinor: 0 } });
    });
  });

  describe('GET /api/shows/:id/seats', () => {
    let showId: string;
    let bookingId: string;

    beforeEach(async () => {
      showId = (await createShow()).id;
      const booking = await prisma.booking.create({
        data: { showId, customerRef: 'customer-1', totalMinor: 50_000 },
      });
      bookingId = booking.id;
    });

    async function seatIdOf(rowLabel: string, seatNumber: number): Promise<string> {
      const seat = await prisma.seat.findUniqueOrThrow({
        where: { screenId_rowLabel_seatNumber: { screenId, rowLabel, seatNumber } },
      });
      return seat.id;
    }

    // No booking API yet, so seat states are written straight to show_seats, from the database
    // clock like the real booking code will. A negative holdMinutes gives an expired hold.
    async function reserveSeat(seatNumber: number, holdMinutes: number): Promise<void> {
      const seatId = await seatIdOf('A', seatNumber);
      await prisma.$executeRaw`
        UPDATE show_seats
        SET status = 'reserved',
            booking_id = ${bookingId}::uuid,
            held_until = now() + make_interval(mins => ${holdMinutes}::int)
        WHERE show_id = ${showId}::uuid AND seat_id = ${seatId}::uuid
      `;
    }

    async function bookSeat(seatNumber: number): Promise<void> {
      const seatId = await seatIdOf('A', seatNumber);
      await prisma.$executeRaw`
        UPDATE show_seats
        SET status = 'booked', booking_id = ${bookingId}::uuid, held_until = NULL
        WHERE show_id = ${showId}::uuid AND seat_id = ${seatId}::uuid
      `;
    }

    async function getSeatMap(): Promise<SeatMap> {
      const res = await request(app).get(`/api/shows/${showId}/seats`);
      expect(res.status).toBe(200);
      return (res.body as { data: SeatMap }).data;
    }

    function statusesOf(seatMap: SeatMap): string[] {
      return seatMap.rows.flatMap((row) => row.seats.map((seat) => seat.status));
    }

    it('returns every seat of a new show as available', async () => {
      const res = await request(app).get(`/api/shows/${showId}/seats`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        data: {
          showId,
          available: 3,
          rows: [
            {
              row: 'A',
              seats: [1, 2, 3].map((seatNumber) => ({
                id: expect.stringMatching(uuidV7) as string,
                seatNumber,
                category: 'standard',
                status: 'available',
              })),
            },
          ],
        },
      });
    });

    it('shows booked seats and seats on an active hold as unavailable', async () => {
      await bookSeat(1);
      await reserveSeat(2, 10);

      const seatMap = await getSeatMap();

      expect(statusesOf(seatMap)).toEqual(['unavailable', 'unavailable', 'available']);
      expect(seatMap.available).toBe(1);
    });

    it('shows a seat whose hold has expired as available', async () => {
      await reserveSeat(1, -1);

      const seatMap = await getSeatMap();

      expect(statusesOf(seatMap)).toEqual(['available', 'available', 'available']);
      expect(seatMap.available).toBe(3);
    });

    // B10 is created before B2 and gets the smaller uuidv7, so only a sort by
    // seat_number as an integer puts B2 first.
    it('orders rows by label and seats by number', async () => {
      await prisma.seat.createMany({
        data: [10, 2].map((seatNumber) => ({
          screenId,
          rowLabel: 'B',
          seatNumber,
          category: 'premium',
        })),
      });
      const otherShow = await createShow({ startsAt: '2026-12-02T14:30:00.000Z' });

      const res = await request(app).get(`/api/shows/${otherShow.id}/seats`);

      expect(res.status).toBe(200);
      const { rows } = (res.body as { data: SeatMap }).data;
      expect(rows.map((row) => row.row)).toEqual(['A', 'B']);
      expect(rows[1]?.seats.map((seat) => seat.seatNumber)).toEqual([2, 10]);
    });

    // One statement for the whole map: the 404 comes from an empty result, not a separate lookup.
    // toHaveLength on the list prints the statements when it fails.
    it('loads the seat map in exactly one query', async () => {
      queryCounter.reset();

      await getSeatMap();

      expect(queryCounter.queries()).toHaveLength(1);
    });

    it('returns 404 when the show does not exist', async () => {
      const res = await request(app).get(`/api/shows/${missingId}/seats`);

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'SHOW_NOT_FOUND' } });
    });
  });

  describe('GET /api/events/:eventId/shows', () => {
    let otherScreenId: string;
    let early: Show;
    let late: Show;

    // early on Screen 2, late on Screen 1, plus a show of another event that must not appear.
    beforeEach(async () => {
      otherScreenId = await createScreenId('Screen 2');
      late = await createShow({ startsAt: '2026-12-02T14:30:00.000Z' });
      early = await createShow({ screenId: otherScreenId, startsAt: '2026-12-01T14:30:00.000Z' });
      const otherEventId = await createEventId('Rock concert');
      await createShow({ eventId: otherEventId, startsAt: '2026-12-03T14:30:00.000Z' });
    });

    function listingOf(body: unknown): ShowListingRow[] {
      return (body as { data: ShowListingRow[] }).data;
    }

    // Same seat-state setup as the seat map tests: A1 booked, A2 on an active hold, A3 on an
    // expired hold. Written straight to show_seats from the database clock.
    async function setSeatStates(showId: string): Promise<void> {
      const booking = await prisma.booking.create({
        data: { showId, customerRef: 'customer-1', totalMinor: 50_000 },
      });
      await prisma.$executeRaw`
        UPDATE show_seats ss
        SET status = CASE st.seat_number WHEN 1 THEN 'booked' ELSE 'reserved' END,
            booking_id = ${booking.id}::uuid,
            held_until = CASE st.seat_number
              WHEN 1 THEN NULL
              WHEN 2 THEN now() + interval '10 minutes'
              ELSE now() - interval '1 minute'
            END
        FROM seats st
        WHERE st.id = ss.seat_id AND ss.show_id = ${showId}::uuid
      `;
    }

    it('returns the event shows with venue, screen and seat count, ordered by startsAt', async () => {
      const res = await request(app).get(`/api/events/${eventId}/shows`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        data: [
          {
            id: early.id,
            startsAt: early.startsAt,
            endsAt: early.endsAt,
            priceMinor: early.priceMinor,
            venueName: 'Venue for Screen 2',
            screenName: 'Screen 2',
            available: 3,
          },
          {
            id: late.id,
            startsAt: late.startsAt,
            endsAt: late.endsAt,
            priceMinor: late.priceMinor,
            venueName: 'Venue for Screen 1',
            screenName: 'Screen 1',
            available: 3,
          },
        ],
        pagination: { limit: 20, offset: 0, total: 2 },
      });
    });

    it('counts free seats and expired holds as available, not booked seats or active holds', async () => {
      await setSeatStates(late.id);

      const res = await request(app).get(`/api/events/${eventId}/shows`);

      expect(res.status).toBe(200);
      expect(listingOf(res.body).map((show) => show.available)).toEqual([3, 1]);
    });

    it('breaks startsAt ties by id', async () => {
      const thirdScreenId = await createScreenId('Screen 3');
      await createShow({ screenId: thirdScreenId, startsAt: early.startsAt });

      const res = await request(app).get(`/api/events/${eventId}/shows?limit=2`);

      const ids = listingOf(res.body).map((show) => show.id);
      expect(ids).toEqual([...ids].sort());
    });

    it('pages with limit and offset while total counts every show of the event', async () => {
      const res = await request(app).get(`/api/events/${eventId}/shows?limit=1&offset=1`);

      expect(res.status).toBe(200);
      expect(listingOf(res.body).map((show) => show.id)).toEqual([late.id]);
      expect(res.body).toMatchObject({ pagination: { limit: 1, offset: 1, total: 2 } });
    });

    it('returns an empty list for an event with no shows', async () => {
      const emptyEventId = await createEventId('Jazz night');

      const res = await request(app).get(`/api/events/${emptyEventId}/shows`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ data: [], pagination: { limit: 20, offset: 0, total: 0 } });
    });

    it('returns 404 when the event does not exist', async () => {
      const res = await request(app).get(`/api/events/${missingId}/shows`);

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'EVENT_NOT_FOUND' } });
    });

    async function countListingQueries(expectedShows: number): Promise<number> {
      queryCounter.reset();
      const res = await request(app).get(`/api/events/${eventId}/shows`);
      expect(listingOf(res.body)).toHaveLength(expectedShows);
      return queryCounter.count();
    }

    // 1: the event exists check, 2: the page with seat counts, 3: the total.
    // Exact count: an upper bound would still pass if the event check were dropped.
    it('lists shows in exactly three queries', async () => {
      queryCounter.reset();

      const res = await request(app).get(`/api/events/${eventId}/shows`);

      expect(res.status).toBe(200);
      expect(queryCounter.queries()).toHaveLength(3);
    });

    // An N+1 grows with the rows. A count that stays flat from 2 to 10 shows proves there isn't one.
    it('makes the same number of queries with 10 shows as with 2', async () => {
      const withTwo = await countListingQueries(2);

      // Dec 4 to 11 on Screen 1, one per day, so none overlap the setup shows.
      for (let day = 4; day <= 11; day++) {
        await createShow({ startsAt: `2026-12-${String(day).padStart(2, '0')}T14:30:00.000Z` });
      }
      const withTen = await countListingQueries(10);

      expect(withTen).toBe(withTwo);
      expect(withTen).toBe(3);
    });
  });

  describe('DELETE /api/shows/:id', () => {
    it('removes the show so it can no longer be fetched', async () => {
      const created = await createShow();

      const res = await request(app).delete(`/api/shows/${created.id}`);
      expect(res.status).toBe(204);

      const fetched = await request(app).get(`/api/shows/${created.id}`);
      expect(fetched.status).toBe(404);
    });

    it('returns 404 when the show does not exist', async () => {
      const res = await request(app).delete(`/api/shows/${missingId}`);

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'SHOW_NOT_FOUND' } });
    });
  });
});
