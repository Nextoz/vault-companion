import { describe, expect, it } from 'vitest';
import {
  MORNING_BRIEF_STATUS_PATH,
  MORNING_BRIEF_PATH,
  morningBriefOperationId,
  parseBriefFile,
  serializeBriefFile,
  type BriefFile,
} from '@vault-companion/domain';
import { ScoutStatus } from '@vault-companion/contracts';
import { InMemoryStore } from '@vault-companion/domain/testing';
import type { LogRecord } from './log.ts';
import type { MorningBriefCandidates } from './morning-brief-gather.ts';
import type { BriefEmail, BriefMailer } from './morning-brief-email.ts';
import { BRIEF_CRONS, runBriefJob } from './morning-brief-job.ts';
import type { ModelChat } from './claude-chat.ts';

const DATE = '2026-06-15';
const NOW = `${DATE}T04:30:05Z`;
const TZ = 'Europe/Copenhagen';
const TODO_TEXT = 'SENTINEL-CANDIDATE-TODO';

const candidates = (over: Partial<MorningBriefCandidates> = {}): MorningBriefCandidates => ({
  todos: [{ text: TODO_TEXT, due: DATE, bill: false }],
  events: [],
  metrics: [],
  mood: { mood: -1, energy: 0, sleep: 7 },
  trainingRecent: { count: 0, dates: [] },
  weatherWindows: [],
  digest: { news: [], research: [], needsYou: [], copenhagen: [], oneThing: null },
  unavailable: [],
  unavailableCodes: {},
  ...over,
});

const seedFile: BriefFile = {
  schemaVersion: 2,
  date: DATE,
  generatedAt: NOW,
  source: 'fallback',
  unavailable: ['mail'],
  unavailableReasons: {},
  brief: {
    meetings: [],
    source: 'fallback',
    dayLine: `${DATE}: 0 free block(s), 0 todo candidate(s).`,
    gaps: [],
    todos: [],
  },
};

const modelChat: ModelChat = {
  chat: async () => ({
    kind: 'ok',
    text: JSON.stringify({
      dayLine: 'A short day with room to breathe.',
      gaps: [],
      todos: [{ id: 0, firstStep: 'Open the letter.' }],
      encouragement: 'One step is enough.',
    }),
  }),
};

async function run(
  store: InMemoryStore,
  opts: { cron?: string; now?: string; chat?: ModelChat; mailer?: BriefMailer; gather?: (day: string) => Promise<MorningBriefCandidates>; anyHour?: boolean; subrequests?: () => number; budget?: number } = {},
) {
  const logs: LogRecord[] = [];
  await runBriefJob(opts.cron ?? BRIEF_CRONS.summer, {
    store,
    gather: opts.gather ?? (async () => candidates()),
    ...(opts.chat ? { chat: opts.chat } : {}),
    ...(opts.mailer ? { mailer: opts.mailer } : {}),
    now: () => new Date(opts.now ?? NOW),
    timeZone: TZ,
    log: (r) => logs.push(r),
    ...(opts.anyHour !== undefined ? { anyHour: opts.anyHour } : {}),
    ...(opts.subrequests ? { subrequests: opts.subrequests } : {}),
    ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
  });
  return logs;
}

const status = (store: InMemoryStore): ScoutStatus | null => {
  const text = store.text(MORNING_BRIEF_STATUS_PATH);
  return text === null ? null : ScoutStatus.parse(JSON.parse(text));
};

function spyMailer(): { mailer: BriefMailer; sent: BriefEmail[] } {
  const sent: BriefEmail[] = [];
  return { mailer: { send: async (message) => { sent.push(message); } }, sent };
}

describe('morning brief job (ADR-0046)', () => {
  it('a non-06 Copenhagen hour skips before any read, model call, or write', async () => {
    const store = await InMemoryStore.create({});
    const logs = await run(store, { now: `${DATE}T03:30:05Z` });
    expect(store.calls).toEqual([]);
    expect(store.writeCalls).toBe(0);
    expect(store.text(MORNING_BRIEF_PATH)).toBeNull();
    expect(logs).toMatchObject([{ route: 'cron:morning-brief', status: 204, errorCode: 'skipped' }]);
  });

  it('runs only in the Copenhagen 06..11 catch-up window', async () => {
    const windowed = [
      [`${DATE}T03:30:05Z`, false],
      [`${DATE}T04:30:05Z`, true],
      [`${DATE}T09:30:05Z`, true],
      [`${DATE}T10:30:05Z`, false],
    ] as const;
    for (const [instant, runs] of windowed) {
      const store = await InMemoryStore.create({});
      const logs = await run(store, { now: instant });
      expect(store.writeCalls).toBe(runs ? 2 : 0);
      expect(logs).toMatchObject(runs ? [{ status: 200 }] : [{ status: 204, errorCode: 'skipped' }]);
    }
  });

  it('BRIEF_ANY_HOUR skips only the hour guard, so an off-window proof run still writes', async () => {
    const offWindow = `${DATE}T03:30:05Z`;
    const guarded = await InMemoryStore.create({});
    await run(guarded, { now: offWindow });
    expect(guarded.writeCalls).toBe(0);

    const proof = await InMemoryStore.create({});
    const logs = await run(proof, { now: offWindow, anyHour: true });
    expect(proof.writeCalls).toBe(2);
    expect(proof.text(MORNING_BRIEF_PATH)).not.toBeNull();
    expect(logs).toMatchObject([{ status: 200 }]);
  });

  it('writes the fallback brief and the status record when no chat is configured', async () => {
    const store = await InMemoryStore.create({});
    const logs = await run(store);
    expect(store.writeCalls).toBe(2);
    const parsed = parseBriefFile(store.text(MORNING_BRIEF_PATH));
    expect(parsed).toMatchObject({ schemaVersion: 2, date: DATE, source: 'fallback', unavailable: [] });
    expect(parsed?.brief.source).toBe('fallback');
    const op = await morningBriefOperationId(DATE);
    const commits = store.commitsWithOp(op);
    expect(commits).toHaveLength(2);
    expect((await store.readCommit(commits[0]!))?.files.map((f) => f.path)).toEqual([MORNING_BRIEF_PATH]);
    expect((await store.readCommit(commits[1]!))?.files.map((f) => f.path)).toEqual([MORNING_BRIEF_STATUS_PATH]);
    expect(logs).toMatchObject([{ status: 200, operationId: await morningBriefOperationId(DATE) }]);
    expect(JSON.stringify(logs)).not.toContain(TODO_TEXT);
    expect(status(store)?.displayName).toBe('Morning Brief');
    expect(status(store)?.runStatus).toBe('degraded');
  });

  it('writes the model brief when the chat returns a valid reply', async () => {
    const store = await InMemoryStore.create({});
    const logs = await run(store, { chat: modelChat });
    const parsed = parseBriefFile(store.text(MORNING_BRIEF_PATH));
    expect(parsed?.source).toBe('model');
    expect(parsed?.brief.todos[0]).toMatchObject({ id: 0, text: TODO_TEXT, firstStep: 'Open the letter.' });
    expect(logs).toMatchObject([{ status: 200 }]);
  });

  it('suppresses free blocks when calendar is unavailable', async () => {
    const store = await InMemoryStore.create({});
    const event = { title: 'Focus block', start: '2026-06-15T10:00:00.000Z', end: '2026-06-15T11:00:00.000Z', allDay: false };
    const logs = await run(store, {
      gather: async () => candidates({ events: [event], unavailable: ['calendar'] }),
    });
    const parsed = parseBriefFile(store.text(MORNING_BRIEF_PATH));
    expect(parsed?.brief.gaps).toEqual([]);
    expect(parsed?.unavailable).toEqual(['calendar']);
    expect(JSON.stringify(logs)).not.toContain('mail');
  });

  it('falls back when the model output is invalid and never writes model text', async () => {
    const junk = 'SENTINEL-MODEL-JUNK';
    const store = await InMemoryStore.create({});
    const logs = await run(store, { chat: { chat: async () => ({ kind: 'ok', text: junk }) } });
    const parsed = parseBriefFile(store.text(MORNING_BRIEF_PATH));
    expect(parsed?.source).toBe('fallback');
    expect(parsed?.brief.source).toBe('fallback');
    expect(store.text(MORNING_BRIEF_PATH)).not.toContain(junk);
    expect(JSON.stringify(logs)).not.toContain(junk);
  });

  it('does nothing when today is already written (second cron/retry dedupe)', async () => {
    const store = await InMemoryStore.create({ [MORNING_BRIEF_PATH]: serializeBriefFile(seedFile) });
    let gathers = 0;
    const logs = await run(store, { gather: async () => { gathers++; return candidates(); } });
    expect(gathers).toBe(0);
    expect(store.writeCalls).toBe(1);
    expect(logs).toMatchObject([{ status: 204, errorCode: 'already-written' }]);
    expect(status(store)?.runStatus).toBe('success');
  });

  it('a catch-up run keeps the status of the run that wrote the brief', async () => {
    const store = await InMemoryStore.create({});
    await run(store, { gather: async () => candidates({ unavailable: ['calendar'], unavailableCodes: { calendar: 'google-reauth-needed' } }) });
    const first = store.text(MORNING_BRIEF_STATUS_PATH);
    expect(status(store)).toMatchObject({ runStatus: 'degraded', lastError: 'unavailable:calendar' });
    const writes = store.writeCalls;

    const logs = await run(store, { now: `${DATE}T05:31:05Z` });
    expect(store.writeCalls).toBe(writes);
    expect(store.text(MORNING_BRIEF_STATUS_PATH)).toBe(first);
    expect(logs).toMatchObject([{ status: 204, errorCode: 'already-written' }]);
  });

  it('a catch-up run still records the day when the last record is a failure or from another day', async () => {
    const failedDay = await InMemoryStore.create({});
    await run(failedDay, { gather: async () => { throw new Error('boom'); } });
    expect(status(failedDay)?.runStatus).toBe('failed');
    const withBrief = await InMemoryStore.create({
      [MORNING_BRIEF_PATH]: serializeBriefFile(seedFile),
      [MORNING_BRIEF_STATUS_PATH]: failedDay.text(MORNING_BRIEF_STATUS_PATH)!,
    });
    await run(withBrief, { now: `${DATE}T05:31:05Z` });
    expect(status(withBrief)?.runStatus).toBe('success');

    const yesterday = await InMemoryStore.create({});
    await run(yesterday, { now: '2026-06-14T04:30:05Z' });
    const nextDay = await InMemoryStore.create({
      [MORNING_BRIEF_PATH]: serializeBriefFile(seedFile),
      [MORNING_BRIEF_STATUS_PATH]: yesterday.text(MORNING_BRIEF_STATUS_PATH)!,
    });
    await run(nextDay);
    expect(status(nextDay)?.lastAttemptAt).toContain(DATE);
  });

  it('refuses an existing unreadable file and does not call the model', async () => {
    const store = await InMemoryStore.create({ [MORNING_BRIEF_PATH]: 'not json' });
    let gathers = 0;
    const logs = await run(store, { gather: async () => { gathers++; return candidates(); } });
    expect(gathers).toBe(0);
    expect(store.writeCalls).toBe(1);
    expect(logs).toMatchObject([{ status: 503, errorCode: 'not-written:unreadable' }]);
    expect(status(store)?.runStatus).toBe('failed');
    expect(status(store)?.lastError).toBe('not-written:unreadable');
  });

  it('a thrown gatherer still writes the failure status record and never puts brief text in it', async () => {
    const store = await InMemoryStore.create({});
    const logs = await run(store, { gather: async () => { throw new Error('SENTINEL-GATHER-TEXT'); } });
    expect(store.writeCalls).toBe(1);
    expect(store.text(MORNING_BRIEF_PATH)).toBeNull();
    expect(status(store)?.runStatus).toBe('failed');
    expect(status(store)?.lastError).toBe('internal');
    expect(JSON.stringify(status(store))).not.toContain(TODO_TEXT);
    expect(JSON.stringify(status(store))).not.toContain('SENTINEL-GATHER-TEXT');
    expect(logs).toMatchObject([{ status: 500, errorCode: 'internal' }]);
  });

  it('a CAS conflict is a typed outcome and never overwrites', async () => {
    const store = await InMemoryStore.create({});
    const head = store.headCommit;
    const submitted: { baseCommit: string; expect: 'absent' | 'regular-file'; path: string }[] = [];
    store.writeFile = async (req) => {
      submitted.push({ baseCommit: req.baseCommit, expect: req.expect, path: req.path });
      return { ok: false, reason: 'precondition-failed' };
    };
    const logs = await run(store);
    expect(submitted).toEqual([{ baseCommit: head, expect: 'absent', path: MORNING_BRIEF_PATH }]);
    expect(store.text(MORNING_BRIEF_PATH)).toBeNull();
    expect(logs).toMatchObject([{ status: 503, errorCode: 'not-written:precondition-failed' }]);
  });

  it('an unknown cron does nothing', async () => {
    const store = await InMemoryStore.create({});
    const logs = await run(store, { cron: '0 0 * * *' });
    expect(store.calls).toEqual([]);
    expect(store.writeCalls).toBe(0);
    expect(logs).toMatchObject([{ status: 400, errorCode: 'unknown-cron' }]);
  });

  it('emails the committed brief exactly once with the date subject and the brief body', async () => {
    const store = await InMemoryStore.create({});
    const { mailer, sent } = spyMailer();
    const logs = await run(store, { mailer });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe(`Morning Brief - ${DATE}`);
    expect(sent[0]!.text).toContain(`${DATE}: no meetings.`);
    expect(logs).toMatchObject([{ status: 200, operationId: await morningBriefOperationId(DATE) }]);
  });

  it('never emails on already-written, skipped, or not-written runs', async () => {
    const already = await InMemoryStore.create({ [MORNING_BRIEF_PATH]: serializeBriefFile(seedFile) });
    const existing = spyMailer();
    await run(already, { mailer: existing.mailer });
    expect(existing.sent).toEqual([]);

    const skipped = await InMemoryStore.create({});
    const early = spyMailer();
    await run(skipped, { mailer: early.mailer, now: `${DATE}T03:30:05Z` });
    expect(early.sent).toEqual([]);

    const conflict = await InMemoryStore.create({});
    conflict.writeFile = async () => ({ ok: false, reason: 'precondition-failed' });
    const refused = spyMailer();
    await run(conflict, { mailer: refused.mailer });
    expect(refused.sent).toEqual([]);
  });

  it('keeps the commit when the email send throws and logs only email-failed', async () => {
    const store = await InMemoryStore.create({});
    const boom = 'BOOM-BODY-TEXT';
    const mailer: BriefMailer = { send: async () => { throw new Error(boom); } };
    const logs = await run(store, { mailer });
    expect(store.writeCalls).toBe(2);
    expect(store.text(MORNING_BRIEF_PATH)).not.toBeNull();
    expect(logs).toMatchObject([
      { status: 200, operationId: await morningBriefOperationId(DATE) },
      { status: 200, errorCode: 'email-failed' },
    ]);
    expect(JSON.stringify(logs)).not.toContain(boom);
  });

  it('never puts the email subject, body, or candidate text in the log', async () => {
    const store = await InMemoryStore.create({});
    const { mailer, sent } = spyMailer();
    const logs = await run(store, { mailer });
    const logged = JSON.stringify(logs);
    expect(logged).not.toContain(sent[0]!.subject);
    expect(logged).not.toContain('free block(s)');
    expect(logged).not.toContain(TODO_TEXT);
  });

  it('records the fixed per-reader codes on the committed run, and only codes', async () => {
    const store = await InMemoryStore.create({});
    const logs = await run(store, {
      gather: async () => candidates({
        unavailable: ['calendar', 'mail'],
        unavailableCodes: { calendar: 'google-reauth-needed', mail: 'upstream-unavailable' },
      }),
    });
    expect(logs).toMatchObject([{ status: 200, unavailableCodes: { calendar: 'google-reauth-needed', mail: 'upstream-unavailable' } }]);
    expect(JSON.stringify(logs)).not.toContain(TODO_TEXT);
  });
});

const meeting = (title: string, hour: number, end: number) => ({ title,
  start: `${DATE}T${String(hour).padStart(2, '0')}:00:00.000Z`,
  end: `${DATE}T${String(end).padStart(2, '0')}:00:00.000Z`, allDay: false,
  link: 'https://calendar.google.com/calendar/event?eid=synthetic',
});

it.each([false, true])('writes three sorted meetings with clashes; model=%s', async (model) => {
  const store = await InMemoryStore.create({});
  let prompt = '';
  const chat: ModelChat = { chat: async ({ user }) => { prompt = user; return { kind: 'ok', text: JSON.stringify({
    dayLine: 'An open day with an open block.', todos: [{ id: 0, firstStep: 'Start.' }], encouragement: 'Go.' }) }; } };
  const logs = await run(store, { ...(model ? { chat } : {}), gather: async () => candidates({
    events: [meeting('SYNTHETIC-C', 14, 15), meeting('SYNTHETIC-B', 10, 12), meeting('SYNTHETIC-A', 9, 11)],
    digest: { hackerNews: [{ title: 'SYNTHETIC-HN', line: '100 points; 20 comments on Hacker News', url: 'https://news.ycombinator.com/item?id=123' }], hackerNewsUnavailable: false, news: [{ title: 'SYNTHETIC-DIGEST', line: 'A synthetic digest line.', url: 'https://example.test/d' }], research: [], needsYou: [{ title: 'SYNTHETIC-NEEDS-YOU', line: 'A synthetic mail line.', url: 'https://mail.google.com/mail/u/0/#inbox/synthetic' }], copenhagen: [{ title: '17:00 SYNTHETIC-EVENT', line: 'A synthetic plan.', url: 'https://www.google.com/calendar/event?eid=synthetic' }], oneThing: { text: 'SYNTHETIC-ONETHING' } },
  }) });
  const file = parseBriefFile(store.text(MORNING_BRIEF_PATH))!;
  expect(file.schemaVersion).toBe(2);
  expect(file.brief.meetings.map((m) => [m.title, m.clash, m.clashWith])).toEqual([
    ['SYNTHETIC-A', true, 'SYNTHETIC-B'], ['SYNTHETIC-B', true, 'SYNTHETIC-A'], ['SYNTHETIC-C', false, undefined],
  ]);
  expect(file.brief.meetings[0]?.link).toContain('https://calendar.google.com/');
  expect(file.brief.dayLine).toBe(`${DATE}: 3 meetings, first at 11:00, 2 clashes.`);
  expect(file.brief.dayLine).not.toMatch(/open/i);
  // The digest is written through unchanged and never reaches the model prompt.
  expect(file.brief.news?.[0]?.title).toBe('SYNTHETIC-DIGEST');
  expect(file.brief.hackerNews?.[0]?.title).toBe('SYNTHETIC-HN');
  expect(file.brief.hackerNewsUnavailable).toBe(false);
  expect(file.brief.needsYou?.[0]?.title).toBe('SYNTHETIC-NEEDS-YOU');
  expect(file.brief.copenhagen?.[0]?.title).toBe('17:00 SYNTHETIC-EVENT');
  expect(file.brief.oneThing?.text).toBe('SYNTHETIC-ONETHING');
  expect(prompt).not.toContain('SYNTHETIC-');
  if (model) expect(prompt).toContain('Clashing meetings: 2');
  expect(JSON.stringify(logs)).not.toContain('SYNTHETIC-');
});

it('writes a busy day with six meetings and two separate clash groups', async () => {
  const store = await InMemoryStore.create({});
  await run(store, { gather: async () => candidates({ events: [
    meeting('A', 7, 9), meeting('B', 8, 10), meeting('C', 11, 13),
    meeting('D', 12, 14), meeting('E', 15, 16), meeting('F', 17, 18),
  ] }) });
  const brief = parseBriefFile(store.text(MORNING_BRIEF_PATH))!.brief;
  expect(brief.meetings.map((m) => m.clash)).toEqual([true, true, true, true, false, false]);
  expect(brief.dayLine).toBe(`${DATE}: 6 meetings, first at 09:00, 4 clashes.`);
  expect(brief.dayLine).not.toMatch(/open/i);
});

it.each([false, true])('persists partial-failure reasons and suppresses failed-calendar gaps; model=%s', async (model) => {
  const store = await InMemoryStore.create({});
  await run(store, { ...(model ? { chat: modelChat } : {}), gather: async () => candidates({
    unavailable: ['calendar', 'weather'], unavailableCodes: { calendar: 'google-reauth-needed', weather: 'threw' },
  }) });
  const file = parseBriefFile(store.text(MORNING_BRIEF_PATH))!;
  expect(file.unavailable).toEqual(['calendar', 'weather']);
  expect(file.unavailableReasons).toEqual({ calendar: 'google-reauth-needed', weather: 'threw' });
  expect(file.brief.gaps).toEqual([]);
  expect(file.brief.meetings).toEqual([]);
  expect(file.brief.todos).toHaveLength(1);
  expect(file.brief.dayLine).toContain('Calendar unavailable (google-reauth-needed)');
  expect(file.brief.dayLine).not.toMatch(/open/i);
});

it('an empty available calendar has zero meetings and a real free block', async () => {
  const store = await InMemoryStore.create({});
  await run(store);
  const file = parseBriefFile(store.text(MORNING_BRIEF_PATH))!;
  expect(file.brief.meetings).toEqual([]);
  expect(file.brief.dayLine).toBe(`${DATE}: no meetings.`);
  expect(file.brief.gaps).toHaveLength(1);
  expect(file.unavailableReasons).toEqual({});
});

it.each([false, true])('counts all-day events separately and takes the first timed start; timed=%s', async (timed) => {
  const store = await InMemoryStore.create({});
  const events = [
    { ...meeting('SYNTHETIC-ALL-DAY-A', 0, 23), allDay: true },
    { ...meeting('SYNTHETIC-ALL-DAY-B', 0, 23), allDay: true },
    ...(timed ? [meeting('SYNTHETIC-TIMED', 7, 8)] : []),
  ];
  let prompt = '';
  await run(store, { gather: async () => candidates({ events }), chat: { chat: async ({ user }) => {
    prompt = user;
    return { kind: 'ok', text: JSON.stringify({ todos: [{ id: 0, firstStep: 'Start.' }], encouragement: 'Go.' }) };
  } } });
  const file = parseBriefFile(store.text(MORNING_BRIEF_PATH))!;
  const expected = timed ? `${DATE}: 1 meeting, first at 09:00. +2 all-day.` : `${DATE}: no meetings. +2 all-day.`;
  expect(file.source).toBe('model');
  expect(file.brief.dayLine).toBe(expected);
  expect(file.brief.meetings).toHaveLength(events.length);
  expect(prompt).toContain(expected);
  expect(prompt).toContain('Clashing meetings: 0');
  expect(prompt).not.toContain('SYNTHETIC-');
});
