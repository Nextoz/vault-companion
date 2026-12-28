// ADR-0073: an event whose link was never saved is reused, not duplicated. Real service and writer, synthetic Google.
import { CalendarEventCreateRequest, createCalendarLinksService } from '@vault-companion/domain';
import { InMemoryStore } from '@vault-companion/domain/testing';
import { expect, it } from 'vitest';
import { createCalendarService } from './calendar-service.ts';
import { createCalendarWriter } from './calendar-writer.ts';

const ITEM_KEY = 'task:SENTINEL private task text';
const op = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function fakeGoogle() {
  type Event = Record<string, unknown> & { id: string; extendedProperties: { private: Record<string, string> } };
  const events: Event[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === 'oauth2.googleapis.com') return json({ access_token: 't', scope: 'https://www.googleapis.com/auth/calendar.events' });
    if (init?.method === 'POST') {
      const event = { ...JSON.parse(String(init.body)), id: `event-${events.length + 1}` } as Event;
      events.push(event);
      return json({ id: event.id });
    }
    if (init?.method === 'PATCH') {
      const event = events.find((e) => url.pathname.endsWith(`/${e.id}`));
      if (!event) return json({}, 404);
      Object.assign(event, JSON.parse(String(init.body)));
      return json({ id: event.id });
    }
    const [key, value] = url.searchParams.get('privateExtendedProperty')!.split('=');
    return json({ items: events.filter((e) => e.extendedProperties.private[key!] === value).map((e) => ({ id: e.id })) });
  }) as typeof fetch;
  return { events, fetchImpl };
}

async function setup() {
  const store = await InMemoryStore.create({});
  const links = createCalendarLinksService({ store, now: () => new Date('2026-10-04T08:00:00.000Z') });
  const google = fakeGoogle();
  const writer = createCalendarWriter({ clientId: 'c', clientSecret: 's', refreshToken: 'r', fetch: google.fetchImpl, now: () => 0 });
  let linkSaveFails = true;
  const service = createCalendarService({
    writer,
    links: {
      ...links,
      putCalendarLink: async (input) => linkSaveFails
        ? { code: 'upstream-unavailable', message: 'synthetic outage', retryable: true }
        : links.putCalendarLink(input),
    },
  });
  const create = (n: number, over: Record<string, unknown>) => {
    const request = CalendarEventCreateRequest.parse({ operationId: op(n), itemKey: ITEM_KEY, title: 'Synthetic', type: 'none', ...over });
    return service.createCalendarEvent(request, request);
  };
  return { google, create, heal: () => { linkSaveFails = false; } };
}

it('reopening the sheet after a failed link save updates the first event instead of adding another', async () => {
  const { google, create, heal } = await setup();
  await expect(create(1, { start: '2026-10-05T08:00:00+02:00', end: '2026-10-05T09:00:00+02:00' })).resolves.toMatchObject({ code: 'upstream-unavailable' });
  expect(google.events).toHaveLength(1);
  heal();
  // A reopened sheet has a new operation ID, and the owner may have picked another day.
  await expect(create(2, { date: '2026-10-07', title: 'Synthetic moved' })).resolves.toMatchObject({ eventId: 'event-1', link: { operationId: op(2) } });
  expect(google.events).toHaveLength(1);
  expect(google.events[0]).toMatchObject({
    summary: 'Synthetic moved',
    start: { date: '2026-10-07', dateTime: null, timeZone: null },
    end: { date: '2026-10-08', dateTime: null, timeZone: null },
  });
  // Google never receives the item key itself: it can contain task text.
  expect(JSON.stringify(google.events)).not.toContain('SENTINEL');
});

it('another item still gets its own event', async () => {
  const { google, create, heal } = await setup();
  heal();
  await create(1, { date: '2026-10-07' });
  await create(2, { date: '2026-10-07', itemKey: 'task:Another item' });
  expect(google.events.map((e) => e.id)).toEqual(['event-1', 'event-2']);
});
