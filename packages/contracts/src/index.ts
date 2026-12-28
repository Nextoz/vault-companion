// Wire contracts shared by apps/web and apps/worker. See docs/commands.md.
import { z } from 'zod';

// Disallow runtime code generation (eval/Function probe) under strict CSP (script-src 'self') and Cloudflare Workers.
z.config({ jitless: true });

const isoInstant = z.iso.datetime({ offset: true });
const commitSha = z.string().regex(/^[0-9a-f]{40}$/, 'expected a 40-hex commit SHA');
const blobSha = z.string().regex(/^[0-9a-f]{40}$/, 'expected a 40-hex blob SHA');
// No newline characters: a locator always names exactly one line.
/**
 * Longest task line the app reads or writes (gate-3 G3-3). Submitted text is capped far lower (2,000 + 2,000 context), so
 * accepted mutations fit; the domain refuses a write whose resulting line would exceed it (never truncates).
 */
export const MAX_TASK_LINE = 16_000;
const singleLine = z.string().min(1).max(MAX_TASK_LINE).refine((s) => !/[\r\n]/.test(s), 'must be a single line');

/** ADR-0056: a calendar item key may be the full task line plus `task:`/`active:` and the ordinal separator. */
export const CALENDAR_ITEM_KEY_MAX = MAX_TASK_LINE + 32;

export type CalendarItemKind = 'task' | 'active';

/** Calendar-link text identity: NFC plus control/separator removal (the shape `CalendarItemKey` accepts). */
export function normalizeCalendarItemText(text: string): string {
  return text.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
}

/** ADR-0056 stable item key: kind, ordinal among identical lines, and the normalised line text. */
export function calendarItemKey(kind: CalendarItemKind, text: string, ordinal: number): string {
  return `${kind}:${ordinal}:${normalizeCalendarItemText(text)}`;
}

export interface CalendarItemKeyInfo {
  readonly kind: CalendarItemKind;
  readonly ordinal: number;
  readonly text: string;
}

/** Parse the stable ADR-0056 key shape. `text` is already normalised. Never throws. */
export function parseCalendarItemKey(key: string): CalendarItemKeyInfo | null {
  const kindEnd = key.indexOf(':');
  if (kindEnd <= 0) return null;
  const kind = key.slice(0, kindEnd);
  if (kind !== 'task' && kind !== 'active') return null;
  const ordinalEnd = key.indexOf(':', kindEnd + 1);
  if (ordinalEnd <= kindEnd + 1) return null;
  const ordinal = Number(key.slice(kindEnd + 1, ordinalEnd));
  if (!Number.isInteger(ordinal) || ordinal < 1) return null;
  const text = key.slice(ordinalEnd + 1);
  if (text.length === 0) return null;
  return { kind, ordinal, text: normalizeCalendarItemText(text) };
}

export interface LegacyCalendarItemKeyInfo {
  readonly kind: CalendarItemKind;
  readonly text: string;
  readonly blobSha: string;
  readonly lineIndex: number;
  /** True when the pre-ADR-0056 key was truncated by the old 512-character cap. */
  readonly truncated: boolean;
}

/** Parse the pre-ADR-0056 key `task:<blobSha>:<lineIndex>:<text>` (or `active:`). Never throws. */
export function parseLegacyCalendarItemKey(key: string): LegacyCalendarItemKeyInfo | null {
  const kindEnd = key.indexOf(':');
  if (kindEnd <= 0) return null;
  const kind = key.slice(0, kindEnd);
  if (kind !== 'task' && kind !== 'active') return null;
  const shaEnd = key.indexOf(':', kindEnd + 1);
  if (shaEnd <= kindEnd + 1) return null;
  const indexEnd = key.indexOf(':', shaEnd + 1);
  if (indexEnd <= shaEnd + 1) return null;
  const blobSha = key.slice(kindEnd + 1, shaEnd);
  const lineIndexText = key.slice(shaEnd + 1, indexEnd);
  if (!/^[0-9a-f]{40}$/.test(blobSha) || !/^\d+$/.test(lineIndexText)) return null;
  const text = key.slice(indexEnd + 1);
  if (text.length === 0) return null;
  return { kind, text: normalizeCalendarItemText(text), blobSha, lineIndex: Number(lineIndexText), truncated: key.length === 512 };
}

/**
 * Most `known=` commits a task read asks about and the Worker answers (review O1): the watermark plus the oldest
 * unacknowledged receipts. The server answers them all with at most two single-page listings.
 */
export const MAX_KNOWN = 8;

export const TaskLocator = z.strictObject({
  path: z.literal('Tasks/To-Do List.md'),
  blobSha,
  lineIndex: z.number().int().nonnegative(),
  lineText: singleLine,
  /** Identical indexed lines in the blob that was read (vault-contract §3, review F2). */
  occurrencesAtRead: z.number().int().positive(),
  /** ADR-0056: 1-based ordinal among identical `lineText` values in the blob that was read. */
  occurrenceIndex: z.number().int().positive().optional(),
});
export type TaskLocator = z.infer<typeof TaskLocator>;

export const CompleteTaskPayload = z.strictObject({ task: TaskLocator });


export const Priority = z.enum(['highest', 'high', 'medium', 'low', 'lowest']);
export type Priority = z.infer<typeof Priority>;

/** `[[wikilink]]` or http(s) URL naming where a capture came from (bootstrap §3.4). */
const Context = z
  .string()
  .max(2000)
  // No control characters or Unicode line/paragraph separators anywhere (K report gap 16, review F8).
  .refine((s) => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s), 'must not contain control or separator characters')
  .refine((s) => /^\[\[[^[\]]+\]\]$/.test(s) || /^https?:\/\/\S+$/.test(s), 'must be [[wikilink]] or http(s) URL');

export const CaptureTaskPayload = z.strictObject({
  text: z.string().min(1).max(2000),
  priority: Priority.optional(),
  due: z.iso.date().optional(),
  context: Context.optional(),
});

/** ADR-0017: edit one open task's first line in place; only the named changes; null removes a date/priority. */
export const EditTaskChanges = z
  .strictObject({
    text: z.string().min(1).max(2000).refine((s) => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s), 'must be a single line without control characters').optional(),
    due: z.iso.date().nullable().optional(),
    scheduled: z.iso.date().nullable().optional(),
    priority: Priority.nullable().optional(),
  })
  .refine((c) => Object.keys(c).length > 0, 'at least one change');
export const EditTaskPayload = z.strictObject({ task: TaskLocator, changes: EditTaskChanges });

/** ADR-0019: an item line in Tasks/Active Work Now.md, addressed like a task (ADR-0003). */
export const ActiveWorkLocator = z.strictObject({
  path: z.literal('Tasks/Active Work Now.md'),
  blobSha,
  lineIndex: z.number().int().nonnegative(),
  lineText: singleLine,
  occurrencesAtRead: z.number().int().positive(),
  /** ADR-0056: 1-based ordinal among identical `lineText` values in the blob that was read. */
  occurrenceIndex: z.number().int().positive().optional(),
});
export type ActiveWorkLocator = z.infer<typeof ActiveWorkLocator>;
const awText = singleLine.pipe(z.string().max(500));
const awLink = z.string().regex(/^\[\[[^[\]]+\]\]$/, 'must be a [[wikilink]]');
export const CaptureActiveWorkPayload = z.strictObject({
  name: awText,
  next: awText.optional(),
  review: z.iso.date().optional(),
  link: awLink.optional(),
});
export const EditActiveWorkPayload = z.strictObject({
  item: ActiveWorkLocator,
  changes: z
    .strictObject({ name: awText.optional(), next: awText.nullable().optional(), review: z.iso.date().nullable().optional() })
    .refine((c) => Object.keys(c).length > 0, 'at least one change'),
});
export const ReviewActiveWorkPayload = z.discriminatedUnion('action', [
  z.strictObject({ item: ActiveWorkLocator, action: z.literal('keep') }),
  z.strictObject({ item: ActiveWorkLocator, action: z.literal('done') }),
  z.strictObject({ item: ActiveWorkLocator, action: z.literal('park') }),
  z.strictObject({ item: ActiveWorkLocator, action: z.literal('drop'), reason: singleLine.pipe(z.string().max(200)) }),
]);

/** ADR-0022: an Inbox note as read (path + blob), and its new body; frontmatter/BOM/EOL are kept by the server. */
/**
 * A note directly in Inbox/, accepted only in the exact form the server's path policy accepts (paths.ts
 * isStructurallySafePath + NFC): no backslash, %, control or separator characters, no dot-leading or padded name, NFC
 * only — so contract validation and server resolution can never disagree about which file a path names.
 */
const isInboxNoteName = (name: string): boolean =>
  name.length > 3 && name.endsWith('.md') && !name.startsWith('.') && name === name.trim() &&
  ![...name].some((ch) => { const c = ch.codePointAt(0)!; return c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029; });
export const InboxNotePath = z
  .string()
  .max(512)
  .regex(/^Inbox\/[^/\\%]+$/, 'must be a note directly in Inbox/')
  .refine((p) => p === p.normalize('NFC') && isInboxNoteName(p.slice('Inbox/'.length)), 'must be a safe, NFC note name');
export const EditNotePayload = z.strictObject({
  note: z.strictObject({ path: InboxNotePath, blobSha }),
  body: z.string().max(50_000),
});

/** ADR-0024: one swipe decision, appended as one line to Events/Triage/Decisions/YYYY-MM.jsonl. */
export const TriageDecision = z.enum(['go', 'maybe', 'skip', 'attended', 'undo']);
export const TriageOutcome = z.enum(['worth', 'not-worth', 'missed']);
export const TriageSkipReason = z.enum(['topic', 'too-far', 'bad-time', 'too-basic', 'busy']);
export const TriageEventId = z.string().regex(/^[0-9a-f]{20}$/);
export const TriageDecidePayload = z
  .strictObject({
    eventId: TriageEventId,
    decision: TriageDecision,
    outcome: TriageOutcome.nullable().default(null),
    reason: TriageSkipReason.nullable(),
    undoes: z.uuid().nullable(),
    explore: z.boolean(),
    card: z.strictObject({
      title: z.string().max(500),
      category: z.string().max(100).nullable(),
      sourceName: z.string().max(200).nullable(),
      aiScore: z.number().min(0).max(100).nullable(),
      start: isoInstant,
    }),
  })
  .refine((d) => (d.decision === 'attended') === (d.outcome !== null), 'outcome exactly on attended')
  .refine((d) => d.decision !== 'attended' || (d.card.category === null && d.card.sourceName === null && d.card.aiScore === null), 'attended snapshot metadata is null')
  .refine((d) => ['attended', 'undo'].includes(d.decision) || (d.card.category !== null && d.card.sourceName !== null && d.card.aiScore !== null), 'card decision snapshot metadata is present')
  .refine((d) => d.decision !== 'undo' || [d.card.category, d.card.sourceName, d.card.aiScore].every((v) => v === null) ||
    [d.card.category, d.card.sourceName, d.card.aiScore].every((v) => v !== null), 'undo snapshot metadata is consistently null or present')
  .refine((d) => d.reason === null || d.decision === 'skip', 'reason only on skip')
  .refine((d) => (d.decision === 'undo') === (d.undoes !== null), 'undoes exactly on undo');

// ---- Research Radar (ADR-0032): read model + append-only remove/keep/undo decisions ----

/** Canonical paper identity: the first 20 SHA-256 hex chars of the canonical http(s) source URL. */
export const RadarPaperId = z.string().regex(/^[0-9a-f]{20}$/);
/** No control/separator characters in displayed Radar text. */
const radarText = (max: number, min = 1) => z.string().min(min).max(max)
  .refine((s) => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s), 'must not contain control or separator characters');
export const RadarSourceUrl = z.string().max(2000).refine((s) => {
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}, 'must be an http(s) URL');
export const RadarDecision = z.enum(['remove', 'keep', 'undo']);
export type RadarDecision = z.infer<typeof RadarDecision>;
export const RadarCard = z.strictObject({
  title: radarText(500),
  source: RadarSourceUrl,
  topic: radarText(100),
});
export type RadarCard = z.infer<typeof RadarCard>;

export const RadarDecidePayload = z
  .strictObject({
    paperId: RadarPaperId,
    decision: RadarDecision,
    undoes: z.uuid().nullable().default(null),
    card: RadarCard,
  })
  .refine((d) => (d.decision === 'undo') === (d.undoes !== null), 'undoes exactly on undo');
export type RadarDecidePayload = z.infer<typeof RadarDecidePayload>;

export const CaptureNotePayload = z.strictObject({
  text: z.string().min(1).max(50_000),
  context: Context.optional(),
});

const envelope = <T extends string, P extends z.ZodType>(type: T, payload: P) =>
  z.strictObject({
    schemaVersion: z.literal(1),
    operationId: z.uuid(),
    type: z.literal(type),
    occurredAt: isoInstant,
    baseRevision: commitSha,
    payload,
  });

export const ResearchRadarDecideCommand = envelope('ResearchRadarDecide', RadarDecidePayload);
export type ResearchRadarDecideCommand = z.infer<typeof ResearchRadarDecideCommand>;

export const CompleteTaskCommand = envelope('CompleteTask', CompleteTaskPayload);
export type CompleteTaskCommand = z.infer<typeof CompleteTaskCommand>;

/**
 * Undo names its target by carrying the original CompleteTask envelope verbatim (commands.md, review F4/F5), plus the
 * completion's commit from its receipt as a token (ADR-0013). The server verifies the token against Git; a wrong one
 * can only be refused.
 */
export const UndoCompleteTaskPayload = z.strictObject({ target: CompleteTaskCommand, targetCommit: commitSha });

/** Undo of a review action names it verbatim plus its receipt commit; exact inverse only (ADR-0019). */
export const ReviewActiveWorkCommand = envelope('ReviewActiveWork', ReviewActiveWorkPayload);
export type ReviewActiveWorkCommand = z.infer<typeof ReviewActiveWorkCommand>;

export const TRAINING_PATH = 'Health/Training Log.md';
const trainingCommon = {
  when: isoInstant.refine((s) => Date.parse(s) >= Date.parse('2000-01-01T00:00:00Z'), 'must be on or after 2000-01-01T00:00:00Z')
    .refine((s) => Date.parse(s) <= Date.now() + 86_400_000, 'must not be more than one day in the future'),
  duration: z.number().int().min(1).max(600),
  note: z.string().max(280).optional(),
};
export const TrainingSession = z.discriminatedUnion('type', [
  z.strictObject({ ...trainingCommon, type: z.literal('Run'), distance: z.number().min(0.1).max(100) }),
  z.strictObject({ ...trainingCommon, type: z.literal('Gym'), split: z.enum(['Bicep', 'Tricep', 'Legs', 'Swim', 'Group']), className: z.string().trim().min(1).max(60).refine((s) => !/[\r\n\u2028\u2029]/.test(s), 'must not contain a line break').optional(), weight: z.number().min(30).max(250).optional() }).superRefine((session, ctx) => {
    if (session.split === 'Group' && session.className === undefined) ctx.addIssue({ code: 'custom', message: 'class name is required when the split is Group' });
    if (session.split !== 'Group' && session.className !== undefined) ctx.addIssue({ code: 'custom', message: 'class name is only allowed when the split is Group' });
  }),
]);
export type TrainingSession = z.infer<typeof TrainingSession>;
export const LogTrainingCommand = envelope('LogTraining', z.strictObject({ session: TrainingSession }));
export type LogTrainingCommand = z.infer<typeof LogTrainingCommand>;
export const TrainingRow = z.strictObject({ date: z.iso.date(), time: z.string(), type: z.string(), distance: z.string(), duration: z.string(), weight: z.string(), split: z.string(), note: z.string() });
export type TrainingRow = z.infer<typeof TrainingRow>;
/** B12: replace one session row, located by its exact parsed cells, with a canonical row for `session`. */
export const EditTrainingCommand = envelope('EditTraining', z.strictObject({ row: TrainingRow, session: TrainingSession }));
export type EditTrainingCommand = z.infer<typeof EditTrainingCommand>;

/** ADR-0053: the single Learning Gym Log target; read-only except an update to this exact path. */
export const LEARNING_PATH = 'Personal/Learning Gym Log.md';
const learningText = z.string().max(280).refine((s) => !/[\r\n\u2028\u2029]/.test(s), 'must be a single line');
const learningScore = z.union([
  z.number().int().min(0).max(999),
  z.string().min(1).max(8).refine((s) => !/[\r\n|]/.test(s), 'must be one cell without a pipe'),
]);
export const LearningSession = z.strictObject({
  kind: z.string().trim().min(1).max(80).refine((s) => !/[\r\n|]/.test(s), 'must be one cell without a pipe'),
  date: z.iso.date(),
  minutes: z.number().int().min(0).max(600).optional(),
  score: learningScore.optional(),
  detail: learningText.optional(),
  topic: learningText.optional(),
  note: learningText.optional(),
});
export type LearningSession = z.infer<typeof LearningSession>;
export const LogLearningCommand = envelope('LogLearning', z.strictObject({ session: LearningSession }));
export type LogLearningCommand = z.infer<typeof LogLearningCommand>;
export const LearningKind = z.strictObject({ id: z.string(), name: z.string(), scoreMeans: z.string(), status: z.string() });
export type LearningKind = z.infer<typeof LearningKind>;
export const LearningRow = z.strictObject({ date: z.string(), kind: z.string(), minutes: z.string(), score: z.string(), detail: z.string(), topic: z.string(), note: z.string() });
export type LearningRow = z.infer<typeof LearningRow>;

/** ADR-0036: a real calendar date, accepted only as strict `YYYY-MM-DD`. */
const calendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
  .refine((s) => {
    const midnight = `${s}T00:00:00.000Z`;
    return Number.isFinite(Date.parse(midnight)) && new Date(midnight).toISOString().slice(0, 10) === s;
  }, 'must be a valid calendar date');
const moodValue = z.number().int().min(-3).max(3);
const moodSleep = z
  .number()
  .min(0)
  .max(24)
  .refine((n) => Math.abs(n * 2 - Math.round(n * 2)) < 1e-9, 'must be a 0.5-step hour count');
const moodInstant = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'must be a millisecond UTC instant')
  .refine((s) => Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s, 'must be a valid UTC instant');

export const MoodCheckinPayload = z.strictObject({
  date: calendarDate,
  mood: moodValue,
  energy: moodValue,
  sleep: moodSleep,
  checkinAt: moodInstant,
});
export type MoodCheckinPayload = z.infer<typeof MoodCheckinPayload>;

export const MoodCheckinCommand = envelope('MoodCheckin', MoodCheckinPayload);
export type MoodCheckinCommand = z.infer<typeof MoodCheckinCommand>;

/** ADR-0040: one line in the owner's Ready Backlog note; text is sanitised by the kernel, never logged. */
export const ReportFeedbackPayload = z.strictObject({
  kind: z.enum(['bug', 'wish']),
  text: z.string().trim().min(1).max(1000),
  screen: z.string().regex(/^[A-Za-z][A-Za-z0-9 -]{0,30}$/),
  appVersion: z.string().regex(/^[0-9A-Za-z.+-]{1,40}$/),
  date: calendarDate,
});
export type ReportFeedbackPayload = z.infer<typeof ReportFeedbackPayload>;

export const ReportFeedbackCommand = envelope('ReportFeedback', ReportFeedbackPayload);
export type ReportFeedbackCommand = z.infer<typeof ReportFeedbackCommand>;

/** ADR-0062: reading book notes live only at `Books/<Title>.md`; the reading queue note is never a write target. */
export const BOOKS_DIR = 'Books';
export const READING_QUEUE_PATH = 'Books/Reading Queue.md';
export const MAX_BOOK_TITLE = 80;

const BOOK_TITLE_FORBIDDEN = /[/\\:*?"<>|]/;

/**
 * ADR-0062 `<Title>` rule: trimmed, 1-80 characters, no `/ \ : * ? " < > |`, no leading dot, already NFC.
 * Returns the canonical title, or `null` when the title cannot be used for a note path.
 */
export function canonicalBookTitle(raw: string): string | null {
  const title = raw.trim();
  if (title.length < 1 || title.length > MAX_BOOK_TITLE) return null;
  if (BOOK_TITLE_FORBIDDEN.test(title) || title.startsWith('.')) return null;
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(title)) return null;
  return title === title.normalize('NFC') ? title : null;
}

/** `Books/<canonical title>.md`, or `null` for a title that cannot become a path (ADR-0062). */
export function bookNotePath(raw: string): string | null {
  const title = canonicalBookTitle(raw);
  return title === null ? null : `${BOOKS_DIR}/${title}.md`;
}

/** Title text is validated by the domain, so the wire type is deliberately permissive (bounded for safety). */
const bookTitle = z.string().max(1000);
const bookAuthor = z.string().max(200).refine((s) => !/[\r\n\u2028\u2029]/.test(s), 'must be a single line');

export const StartBookPayload = z.strictObject({
  title: bookTitle,
  author: bookAuthor,
  /** Omitted for a book without pages (an audiobook): the note carries no `totalPages`, only reflections can be added. */
  totalPages: z.number().int().min(1).max(100_000).optional(),
});
export type StartBookPayload = z.infer<typeof StartBookPayload>;

/** `page` is validated against the note's current page and `totalPages` by the domain, not by the wire schema. */
export const LogReadingPayload = z.strictObject({
  title: bookTitle,
  page: z.number().int().min(-1_000_000).max(1_000_000),
  date: z.iso.date(),
});
export type LogReadingPayload = z.infer<typeof LogReadingPayload>;

/** `text` may be empty on the wire so the domain can answer the typed `refused:book-reflection-empty`. */
export const SaveReflectionPayload = z.strictObject({
  title: bookTitle,
  date: z.iso.date(),
  text: z.string().max(20_000),
});
export type SaveReflectionPayload = z.infer<typeof SaveReflectionPayload>;

/** ADR-0063: ordinal is 1-based among reflections with this date, in note order. */
export const BookFollowUpRequest = z.strictObject({
  title: bookTitle,
  date: z.iso.date(),
  ordinal: z.number().int().min(1).max(1_000_000),
});
export type BookFollowUpRequest = z.infer<typeof BookFollowUpRequest>;

/** Empty/structurally unsafe text is refused by the kernel, as for SaveReflection. */
export const SaveFollowUpPayload = BookFollowUpRequest.extend({
  question: z.string().max(300),
  answer: z.string().max(20_000),
});
export type SaveFollowUpPayload = z.infer<typeof SaveFollowUpPayload>;

export const BookFollowUpResponse = z.strictObject({
  question: z.string().min(1).max(300).refine((s) => s === s.trim() && !/[\r\n\u2028\u2029#]/.test(s) && s.endsWith('?'), 'must be one short question'),
});
export type BookFollowUpResponse = z.infer<typeof BookFollowUpResponse>;

export const StartBookCommand = envelope('StartBook', StartBookPayload);
export type StartBookCommand = z.infer<typeof StartBookCommand>;
export const LogReadingCommand = envelope('LogReading', LogReadingPayload);
export type LogReadingCommand = z.infer<typeof LogReadingCommand>;
export const SaveReflectionCommand = envelope('SaveReflection', SaveReflectionPayload);
export type SaveReflectionCommand = z.infer<typeof SaveReflectionCommand>;
export const SaveFollowUpCommand = envelope('SaveFollowUp', SaveFollowUpPayload);
export type SaveFollowUpCommand = z.infer<typeof SaveFollowUpCommand>;

const bookUndo = <T extends z.ZodType>(target: T) => z.strictObject({ target, targetCommit: commitSha });
export const UndoSaveFollowUpCommand = envelope('UndoSaveFollowUp', bookUndo(SaveFollowUpCommand));
export type UndoSaveFollowUpCommand = z.infer<typeof UndoSaveFollowUpCommand>;

export const Command = z.discriminatedUnion('type', [
  CompleteTaskCommand,
  LogTrainingCommand,
  envelope('UndoLogTraining', z.strictObject({ target: LogTrainingCommand, targetCommit: commitSha })),
  EditTrainingCommand,
  envelope('UndoEditTraining', z.strictObject({ target: EditTrainingCommand, targetCommit: commitSha })),
  LogLearningCommand,
  envelope('UndoLogLearning', z.strictObject({ target: LogLearningCommand, targetCommit: commitSha })),
  MoodCheckinCommand,
  envelope('UndoMoodCheckin', z.strictObject({ target: MoodCheckinCommand, targetCommit: commitSha })),
  ReportFeedbackCommand,
  envelope('UndoReportFeedback', z.strictObject({ target: ReportFeedbackCommand, targetCommit: commitSha })),
  StartBookCommand,
  envelope('UndoStartBook', bookUndo(StartBookCommand)),
  LogReadingCommand,
  envelope('UndoLogReading', bookUndo(LogReadingCommand)),
  SaveReflectionCommand,
  envelope('UndoSaveReflection', bookUndo(SaveReflectionCommand)),
  SaveFollowUpCommand,
  UndoSaveFollowUpCommand,
  envelope('UndoCompleteTask', UndoCompleteTaskPayload),
  envelope('CaptureTask', CaptureTaskPayload),
  envelope('CaptureNote', CaptureNotePayload),
  envelope('TriageDecide', TriageDecidePayload),
  envelope('EditNote', EditNotePayload),
  envelope('EditTask', EditTaskPayload),
  envelope('CaptureActiveWork', CaptureActiveWorkPayload),
  envelope('EditActiveWork', EditActiveWorkPayload),
  ReviewActiveWorkCommand,
  envelope('UndoActiveWork', z.strictObject({ target: ReviewActiveWorkCommand, targetCommit: commitSha })),
]);
export type Command = z.infer<typeof Command>;
export type CommandType = Command['type'];

export const CompleteEffect = z.strictObject({
  kind: z.literal('completed'),
  completedLineText: singleLine,
  openLineText: singleLine,
  completedInPlace: z.boolean(),
  doneDate: z.iso.date(),
});
export const ReopenEffect = z.strictObject({ kind: z.literal('reopened'), openLineText: singleLine });
export const CaptureTaskEffect = z.strictObject({ kind: z.literal('task-captured'), lineText: singleLine });
export const CaptureNoteEffect = z.strictObject({ kind: z.literal('note-captured'), path: z.string() });
export const EditEffect = z.strictObject({ kind: z.literal('edited'), beforeLineText: singleLine, afterLineText: singleLine });
export const NoteEditedEffect = z.strictObject({ kind: z.literal('note-edited'), path: InboxNotePath });
export const TriageDecidedEffect = z.strictObject({ kind: z.literal('triage-decided'), path: z.string().regex(/^Events\/Triage\/Decisions\/\d{4}-\d{2}\.jsonl$/), decisionId: z.uuid() });
export const ResearchRadarDecidedEffect = z.strictObject({ kind: z.literal('research-radar-decided'), path: z.string().regex(/^Research\/Radar\/Decisions\/\d{4}-\d{2}\.jsonl$/), decisionId: z.uuid() });
export const ActiveWorkEffect = z.strictObject({
  kind: z.literal('active-work'),
  op: z.enum(['captured', 'edited', 'keep', 'done', 'park', 'drop', 'undone']),
  beforeLineText: singleLine.nullable(),
  afterLineText: singleLine.nullable(),
});
export const TrainingEffect = z.strictObject({ kind: z.literal('training'), op: z.enum(['logged', 'edited', 'undone']), lineText: singleLine });
export const MoodEffect = z.strictObject({ kind: z.literal('mood'), op: z.enum(['checked-in', 'undone']) });
export type MoodEffect = z.infer<typeof MoodEffect>;
export const ReportEffect = z.strictObject({ kind: z.literal('report'), op: z.enum(['reported', 'undone']) });
export type ReportEffect = z.infer<typeof ReportEffect>;
export const LearningEffect = z.strictObject({ kind: z.literal('learning'), op: z.enum(['logged', 'undone']), lineText: singleLine });
export type LearningEffect = z.infer<typeof LearningEffect>;
/** ADR-0062: `path` names the book note; never carries reflection text (private vault text). */
export const BookEffect = z.strictObject({ kind: z.literal('book'), op: z.enum(['started', 'logged', 'reflected', 'undone']), path: z.string() });
export type BookEffect = z.infer<typeof BookEffect>;
export const Effect = z.discriminatedUnion('kind', [ReportEffect, MoodEffect, TrainingEffect, LearningEffect, BookEffect, CompleteEffect, ReopenEffect, CaptureTaskEffect, CaptureNoteEffect, EditEffect, ActiveWorkEffect, NoteEditedEffect, TriageDecidedEffect, ResearchRadarDecidedEffect]);
export type Effect = z.infer<typeof Effect>;

export const Receipt = z.strictObject({
  operationId: z.uuid(),
  status: z.enum(['applied', 'already-applied']),
  path: z.string(),
  commitSha,
  blobSha,
  effect: Effect,
  flags: z.array(z.literal('backdated')).optional(),
});
export type Receipt = z.infer<typeof Receipt>;

export const ErrorCode = z.enum([
  'refused:training-table-missing',
  'refused:learning-table-missing',
  'refused:learning-kind-unknown',
  'refused:learning-paste-invalid',
  /** ADR-0062: a book note already exists at `Books/<Title>.md`. */
  'refused:book-exists',
  /** ADR-0062: the title is empty, too long, or contains path/format characters. */
  'refused:book-title-invalid',
  /** ADR-0062: the page is not greater than the current page and at most `totalPages`. */
  'refused:book-page-invalid',
  /** ADR-0062: reflection text is empty after trimming. */
  'refused:book-reflection-empty',
  /** ADR-0062: the note does not have exactly one `## Progress` and one `## Reflections` heading. */
  'refused:book-note-shape',
  'refused:recurring',
  'refused:on-completion',
  'refused:structure',
  'refused:vault-conflict',
  'refused:too-large',
  'refused:already-completed',
  'refused:mixed-eol',
  'refused:encoding',
  'refused:unsupported-status',
  'refused:duplicate-field',
  'refused:path',
  /** ADR-0017: the edit would not round-trip as the requested task line, or changes nothing. */
  'refused:invalid-edit',
  'conflict:task-changed',
  'conflict:mood-changed',
  'conflict:training-changed',
  'conflict:learning-changed',
  /** ADR-0062: the book note changed since the recorded entry; undo it in Obsidian. */
  'conflict:book-changed',
  'conflict:report-changed',
  'conflict:ambiguous',
  'conflict:stale',
  'no-frontmatter',
  'checkin-field-missing',
  'checkin-field-ambiguous',
  'checkin-field-unsupported',
  'checkin-invalid-input',
  'template-unsupported-placeholder',
  'refused:daily-template-missing',
  /** Undo: more than one compare page (250 commits) since the completion (ADR-0013). Undo it in Obsidian. */
  'refused:undo-expired',
  /** ADR-0057: the note is under Health/ or Journal/, which Ask Jev never reads. */
  'jev-excluded-path',
  /** ADR-0057: the note is over the Jev state budget; v1 refuses rather than truncates. */
  'note-too-long',
  /** ADR-0057: no TYPESAFE_API_KEY, or the TypeSafe call failed/timed out. */
  'jev-unavailable',
  /** ADR-0057: the per-day Ask Jev call budget in the Worker is spent. */
  'jev-rate-limited',
  /** ADR-0057: TypeSafe answered in a shape this app cannot read. */
  'jev-bad-answer',
  /** ADR-0063/0071: no Claude key, failed call or timeout. */
  'follow-up-unavailable',
  'follow-up-rate-limited',
  'follow-up-bad-output',
  'reflection-not-found',
  'operation-id-reused',
  'dedupe-unknown',
  /** POST's X-VC-Account differs from the authenticated identity (review A7). Not retryable. */
  'account-mismatch',
  'unauthorized',
  'forbidden',
  'invalid',
  /** A fixed read target does not exist (MB2 morning brief). Not retryable. */
  'not-found',
  'clock-skew',
  'upstream-unavailable',
  /** ADR-0073: a command crashed the server unexpectedly. Retryable, but the queue gives up after a few of these. */
  'internal',
  /** ADR-0044: the OAuth token response granted a scope other than exactly calendar.readonly + gmail.metadata. */
  'google-scope-mismatch',
  /** ADR-0044: the OAuth refresh token was revoked/expired (`invalid_grant`). */
  'google-reauth-needed',
  /** ADR-0052: the calendar-write credential is not configured, so event writes are unavailable. */
  'calendar-write-unavailable',
  /** ADR-0056: a legacy calendar link can not be re-bound to one current item without the owner's check. */
  'calendar-link-needs-recheck',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ApiError = z.strictObject({
  operationId: z.string().optional(),
  code: ErrorCode,
  message: z.string(),
  retryable: z.boolean(),
});
export type ApiError = z.infer<typeof ApiError>;

export const TaskView = z.strictObject({
  locator: TaskLocator,
  description: z.string(),
  status: z.enum(['open', 'done', 'cancelled', 'other']),
  section: z.enum(['open', 'done']),
  priority: Priority.nullable(),
  due: z.iso.date().nullable(),
  scheduled: z.iso.date().nullable(),
  start: z.iso.date().nullable(),
  created: z.iso.date().nullable(),
  done: z.iso.date().nullable(),
  recurring: z.boolean(),
  /** Why the app will not complete this task, if it will not. */
  readOnlyReason: ErrorCode.nullable(),
  links: z.array(z.string()),
});
export type TaskView = z.infer<typeof TaskView>;

export const TasksResponse = z.strictObject({
  vault: z.strictObject({ committedAt: z.iso.datetime({ offset: true }), fromApp: z.boolean() }).nullable(),
  revision: commitSha,
  blobSha,
  today: z.iso.date(),
  timeZone: z.string(),
  /** Present when the file cannot be written (duplicate headings, conflict markers). */
  writeBlock: ApiError.nullable(),
  /** For each `known=` commit the client asked about: is it contained in `revision`? (review F10) */
  known: z.record(commitSha, z.enum(['included', 'not-included'])),
  todayTasks: z.array(TaskView),
  overdue: z.array(TaskView),
  allOpen: z.array(TaskView),
  doneToday: z.array(TaskView),
  /** Task lines longer than MAX_TASK_LINE are left out of the views (never truncated); edit them in Obsidian. */
  omittedLongLines: z.number().int().nonnegative().optional(),
});
export type TasksResponse = z.infer<typeof TasksResponse>;

export const SessionResponse = z.strictObject({ accountKey: z.string().regex(/^[0-9a-f]{64}$/) });

/** Most wikilinks a request may address in one task line (bounds the index; real lines carry a handful). */
export const MAX_LINK_INDEX = 99;

/**
 * Read-only linked note (vault-contract §1 "Linked notes"): the server resolves the n-th wikilink of the task the
 * locator names. There is deliberately no path field — a client path is never accepted.
 */
export const LinkedNoteRequest = z.strictObject({
  /** A task line, or (ADR-0019) an Active Work item line: each locator's path is a fixed literal, never client-chosen. */
  taskLocator: z.union([TaskLocator, ActiveWorkLocator]),
  linkIndex: z.number().int().nonnegative().max(MAX_LINK_INDEX),
});
export type LinkedNoteRequest = z.infer<typeof LinkedNoteRequest>;

/** The request travels base64url(JSON) in this header, so task text never appears in a URL or an access log. */
export const LINKED_NOTE_HEADER = 'X-VC-Locator';
/** Header values above this are refused before decoding (a maximal task line is 16,000 code points). */
export const MAX_LINKED_NOTE_HEADER = 96 * 1024;

export function encodeLinkedNoteHeader(req: LinkedNoteRequest): string {
  const bytes = new TextEncoder().encode(JSON.stringify(req));
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** `null` for anything that is not exactly a valid request. */
export function decodeLinkedNoteHeader(value: string | undefined): LinkedNoteRequest | null {
  if (!value || value.length > MAX_LINKED_NOTE_HEADER || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const bin = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    const parsed = LinkedNoteRequest.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const LinkedNoteRefusalCode = z.enum([
  /** The link names no allowlisted note (or the task has no link at that index). */
  'not-found',
  /** A bare-name link matches several notes. */
  'ambiguous',
  /** Unsafe or out-of-scope target: traversal, absolute, backslash, `%`, denied or non-allowlisted root. */
  'outside-allowlist',
  /** The note, or a folder that must be searched, exceeds what can be read safely (1 MB guard). */
  'too-large',
  /** The task line is no longer where, or what, the locator says. Reload the task list. */
  'task-changed',
  /** The note is not valid UTF-8. */
  'encoding',
]);
export type LinkedNoteRefusalCode = z.infer<typeof LinkedNoteRefusalCode>;

/** 1 MB guard (vault-contract §1): the same limit the GitHub adapter enforces. */
export const MAX_NOTE_BYTES = 1024 * 1024;

export const LinkedNoteResponse = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    /** Commit X every read of this request was pinned to. */
    revision: commitSha,
    path: z.string().min(1).max(512),
    blobSha,
    /** Raw Markdown. The client renders it with raw HTML disabled, then sanitises. */
    markdown: z.string().max(MAX_NOTE_BYTES),
  }),
  z.strictObject({
    status: z.literal('refused'),
    revision: commitSha,
    code: LinkedNoteRefusalCode,
    message: z.string(),
  }),
]);
export type LinkedNoteResponse = z.infer<typeof LinkedNoteResponse>;

/** Read-only context the owner keeps by hand (vault-contract §1, ADR-0012 "chosen work"). Never written by the app. */
export const ACTIVE_WORK_PATH = 'Tasks/Active Work Now.md';

export const ActiveWorkRefusalCode = z.enum([
  /** Larger than the 1 MB guard, or the folder listing needed to prove it is a regular file was truncated. */
  'too-large',
  /** Not valid UTF-8. */
  'encoding',
]);
export type ActiveWorkRefusalCode = z.infer<typeof ActiveWorkRefusalCode>;

export const ActiveWorkResponse = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    revision: commitSha,
    blobSha,
    markdown: z.string().max(MAX_NOTE_BYTES),
    /** ADR-0019: parsed items of `## Now`, in file order; `needsReview` = review date before today. */
    items: z.array(
      z.strictObject({
        locator: ActiveWorkLocator,
        name: z.string(),
        outcome: z.string().nullable(),
        next: z.string().nullable(),
        review: z.iso.date().nullable(),
        link: z.string().nullable(),
        needsReview: z.boolean(),
      }),
    ),
    /** Lines inside `## Now` that are not items (prose, odd hand edits): shown read-only, never rewritten. */
    unknownNowLines: z.array(z.string()),
    today: z.iso.date(),
  }),
  /** No regular file at the path: an ordinary state, not an error. */
  z.strictObject({ status: z.literal('absent'), revision: commitSha }),
  z.strictObject({ status: z.literal('refused'), revision: commitSha, code: ActiveWorkRefusalCode, message: z.string() }),
]);
export type ActiveWorkResponse = z.infer<typeof ActiveWorkResponse>;

// ---- Scout status page (ADR-0020): read-only projection of Automation/Scout Status/*.json ----

export const SCOUT_STATUS_DIR = 'Automation/Scout Status';
const nullableCount = z.number().int().nonnegative().nullable();
/** One status file (schemaVersion 1). Unknown fields are ignored (`z.object` strips); most fields may be null. */
export const ScoutStatus = z.object({
  schemaVersion: z.literal(1),
  scoutId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  displayName: z.string().min(1).max(100),
  schedule: z.string().max(100).nullable(),
  expectedEveryHours: z.number().positive().max(24 * 31).nullable(),
  lastAttemptAt: isoInstant.nullable(),
  lastSuccessAt: isoInstant.nullable(),
  runStatus: z.enum(['running', 'success', 'degraded', 'failed']).nullable().catch(null),
  sources: z.object({ configured: z.number().int().nonnegative(), successful: z.number().int().nonnegative() }).nullable(),
  aiHealth: z.enum(['healthy', 'degraded', 'failed']).nullable().catch(null),
  findings: nullableCount,
  added: nullableCount,
  errors: nullableCount,
  /** Shown as one line, truncated by the server to 200 characters. */
  lastError: z.string().max(200).nullable(),
  latestOutput: z.string().max(500).nullable(),
  history: z
    .array(z.object({
      at: isoInstant,
      status: z.enum(['running', 'success', 'degraded', 'failed']),
      findings: nullableCount,
      /** ADR-0029 amendment: the run's operation ID, so an app-run job can dedupe a re-run. Optional (older records). */
      operationId: z.string().regex(/^[0-9a-f-]{36}$/).optional(),
    }))
    .max(30),
  /**
   * ADR-0029 amendment 2: papers picked but not yet explained (failed or deferred), retried first for 3 days. `path` is
   * the pending note this job wrote and `blobSha` its content, so a note the owner edited is never replaced.
   */
  pending: z.array(z.object({
    url: z.string().max(500),
    title: z.string().max(300).nullable(),
    why: z.string().max(500),
    scoutNote: z.string().max(200),
    firstSeen: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    path: z.string().max(400),
    blobSha: z.string().regex(/^[0-9a-f]{40}$/),
    lastReason: z.enum(['models-unavailable', 'invalid-json', 'url-unreadable', 'budget']),
  })).max(40).optional(),
});
export type ScoutStatus = z.infer<typeof ScoutStatus>;

/** "This morning" (ADR-0029 Part 2): the day's Reading Brief and the explanations of the last days, newest first. */
export const MorningResponse = z.strictObject({
  revision: commitSha,
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  brief: LinkedNoteResponse.nullable(),
  explained: z.array(LinkedNoteResponse).max(10),
});
export type MorningResponse = z.infer<typeof MorningResponse>;

// ---- Morning Brief card (MB2): the Worker-written brief JSON (ADR-0046), read-only ----

/** Same field shapes as `BriefFile.brief` in packages/domain; the domain re-validates the file on every read. */
const MorningBriefGap = z.strictObject({
  blockIndex: z.number().int().nonnegative(),
  start: isoInstant,
  end: isoInstant,
  suggestion: z.string().optional(),
});

const MorningBriefTodo = z.strictObject({
  id: z.number().int().nonnegative(),
  text: z.string(),
  due: z.iso.date().nullable(),
  bill: z.boolean(),
  firstStep: z.string().optional(),
  overdueDays: z.number().int().positive().optional(),
});

export const MorningBriefBody = z.strictObject({
  source: z.enum(['model', 'fallback']),
  dayLine: z.string(),
  stateLine: z.string().optional(),
  meetings: z.array(z.strictObject({
    title: z.string(), start: isoInstant, end: isoInstant, allDay: z.boolean(),
    clash: z.boolean(), clashWith: z.string().optional(), link: z.string().optional(),
  })).optional(),
  gaps: z.array(MorningBriefGap),
  todos: z.array(MorningBriefTodo),
  /** ADR-0059 amendment (MB3b): tracked-digest sections, absent in v1/v2 files that predate them. */
  needsYou: z.array(z.strictObject({ title: z.string(), line: z.string(), url: z.string() })).max(5).optional(),
  copenhagen: z.array(z.strictObject({ title: z.string(), line: z.string(), url: z.string() })).max(3).optional(),
  news: z.array(z.strictObject({ title: z.string(), line: z.string(), url: z.string() })).max(3).optional(),
  research: z.array(z.strictObject({ title: z.string(), line: z.string(), url: z.string() })).max(3).optional(),
  hackerNews: z.array(z.strictObject({ title: z.string(), line: z.string(), url: z.string() })).max(3).optional(),
  hackerNewsUnavailable: z.boolean().optional(),
  oneThing: z.strictObject({ text: z.string(), quote: z.string().optional() }).optional(),
  encouragement: z.string().optional(),
});
export type MorningBriefBody = z.infer<typeof MorningBriefBody>;

/** `Daily/Morning Digest/Morning Brief - latest.json`, projected for the Today card. No path or text is client input. */
export const MorningBriefResponse = z.strictObject({
  revision: commitSha,
  date: z.iso.date(),
  generatedAt: isoInstant,
  source: z.enum(['model', 'fallback']),
  unavailable: z.array(z.string()),
  unavailableReasons: z.record(z.string(), z.union([ErrorCode, z.literal('threw')])).optional(),
  brief: MorningBriefBody,
});
export type MorningBriefResponse = z.infer<typeof MorningBriefResponse>;
export {
  briefHackerNews, briefCopenhagen, briefDigestUnavailable, briefDurationText, briefMeetingRows, briefNeedsYou, briefNews, briefOneThing, briefResearch, briefTimeline, briefTodoAge, briefUnavailableLines,
  type BriefDigestItem, type BriefOneThing, type BriefTimeline, type BriefTimelineRow,
} from './morning-brief-presentation.ts';

/** ADR-0055: no brief file today. The card shows "No brief yet" plus the job's fixed status error code. */
export const MorningBriefMissingResponse = z.strictObject({
  kind: z.literal('missing'),
  revision: commitSha,
  statusError: z.string().max(200).nullable(),
});
export type MorningBriefMissingResponse = z.infer<typeof MorningBriefMissingResponse>;

/** MB2 read result: today's brief file, or a missing file with the reason from `morning-brief.json`. */
export const MorningBriefReadResponse = z.union([MorningBriefResponse, MorningBriefMissingResponse]);
export type MorningBriefReadResponse = z.infer<typeof MorningBriefReadResponse>;

// ---- AI budget card (AB2): the vault-side AI budget JSON under Automation/Scout Status (ADR-0049), read-only ----

/** One provider line. The domain reader parses providers one-by-one, so an unknown `id`/`kind` drops only itself. */
export const AiBudgetProvider = z.strictObject({
  id: z.enum(['claude', 'codex', 'deepseek', 'scaleway', 'coderabbit']),
  label: z.string(),
  kind: z.enum(['percent', 'money', 'count']),
  value: z.number(),
  limit: z.number().nullable(),
  unit: z.string().nullable(),
  resetsAt: isoInstant.nullable(),
  history: z.array(z.number()).nullable(),
});
export type AiBudgetProvider = z.infer<typeof AiBudgetProvider>;

/** `Automation/Scout Status/ai-budget.json`, projected for the Status sheet. No path or value is client input. */
export const AiBudgetResponse = z.strictObject({
  revision: commitSha,
  generatedAt: isoInstant,
  providers: z.array(AiBudgetProvider),
  freeRamGb: z.number().nullable(),
});
export type AiBudgetResponse = z.infer<typeof AiBudgetResponse>;

// ---- AI usage summary (AB3a): per-provider daily usage under AI/Usage (ADR-0051), read-only ----

/** One daily usage row. Days parse one-by-one, so a malformed row drops only itself and counts toward `skipped`. */
export const AiUsageDay = z.object({
  date: z.iso.date(),
  calls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cost: z.number(),
});
export type AiUsageDay = z.infer<typeof AiUsageDay>;

/**
 * One provider's rollup. Unknown provider ids are kept and unknown extra fields ignored, so the vault side can add
 * providers or fields without a break; the reader drops only a provider whose known fields are malformed.
 */
export const AiUsageProvider = z.object({
  label: z.string().optional(),
  currency: z.string().optional(),
  days: z.array(AiUsageDay),
  since: z.iso.date().optional(),
});
export type AiUsageProvider = z.infer<typeof AiUsageProvider>;

/** `AI/Usage/AI Usage Summary.json`, projected read-only. No path or value is client input. */
export const AiUsageResponse = z.strictObject({
  revision: commitSha,
  generatedAt: isoInstant,
  providers: z.record(z.string(), AiUsageProvider),
  /** Malformed provider or day entries dropped from the file. */
  skipped: z.number().int().nonnegative(),
});
export type AiUsageResponse = z.infer<typeof AiUsageResponse>;

export const ScoutsResponse = z.strictObject({
  revision: commitSha,
  /** Server time: staleness never depends on the phone clock. */
  now: isoInstant,
  scouts: z.array(
    z.discriminatedUnion('state', [
      z.strictObject({ state: z.literal('ok'), file: z.string(), status: ScoutStatus }),
      z.strictObject({ state: z.literal('unreadable'), file: z.string() }),
    ]),
  ),
});
export type ScoutsResponse = z.infer<typeof ScoutsResponse>;

// ---- Completion history (ADR-0021): completed tasks by day, read-only ----

export const MAX_HISTORY_ITEMS = 1000;
export const HistoryItem = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('todo'), description: z.string(), doneDate: z.iso.date(), locator: TaskLocator, links: z.array(z.string()) }),
  z.strictObject({ source: z.literal('active-work'), description: z.string(), doneDate: z.iso.date(), locator: ActiveWorkLocator, links: z.array(z.string()) }),
]);
export type HistoryItem = z.infer<typeof HistoryItem>;
export const HistoryResponse = z.strictObject({
  revision: commitSha,
  today: z.iso.date(),
  /** Newest done date first; stable file order within a day; at most MAX_HISTORY_ITEMS. */
  items: z.array(HistoryItem).max(MAX_HISTORY_ITEMS),
});
export type HistoryResponse = z.infer<typeof HistoryResponse>;

// ---- Notes in the app (ADR-0022): Inbox notes list, view, edit ----

export const MAX_NOTES_LISTED = 200;
export const NotesResponse = z.strictObject({
  revision: commitSha,
  /** Newest first by the " - YYYY-MM-DD" name suffix; undated names after, by name. No contents are read. */
  notes: z
    .array(z.strictObject({ path: InboxNotePath, title: z.string(), date: z.iso.date().nullable(), blobSha }))
    .max(MAX_NOTES_LISTED),
});
export type NotesResponse = z.infer<typeof NotesResponse>;
export const NoteReadResponse = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    revision: commitSha,
    path: InboxNotePath,
    blobSha,
    markdown: z.string().max(MAX_NOTE_BYTES),
    /** The leading --- … --- block incl. its line break, or "" (kept byte for byte on edit). */
    frontmatter: z.string(),
    /** Everything after the frontmatter: what the editor shows and replaces. */
    body: z.string(),
  }),
  z.strictObject({ status: z.literal('refused'), revision: commitSha, code: LinkedNoteRefusalCode, message: z.string() }),
]);
export type NoteReadResponse = z.infer<typeof NoteReadResponse>;

/**
 * `GET /api/notes/read` names the note in this header, never in the URL (no note names in access logs). The value is
 * `encodeURIComponent(path)`: header values must be ASCII, note names often are not; `InboxNotePath` rejects `%`, so
 * decoding is unambiguous.
 */
export const NOTE_HEADER = 'X-VC-Note';
export const encodeNoteHeader = (path: string): string => encodeURIComponent(path);
/** `null` unless the header decodes to exactly a valid `InboxNotePath`. */
export function decodeNoteHeader(value: string | undefined): string | null {
  if (!value || value.length > 4096) return null;
  try {
    const parsed = InboxNotePath.safeParse(decodeURIComponent(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// ---- Ask Jev about a note (ADR-0057): typed questions and typed answers, read-only ----

const jevQuestionText = z.string().min(1).max(400);
const jevLabelText = z.string().min(1).max(120);

export const AskJevYesNoQuestion = z.strictObject({
  kind: z.literal('yes-no'),
  question: jevQuestionText,
});
export const AskJevChooseQuestion = z.strictObject({
  kind: z.literal('choose'),
  question: jevQuestionText,
  options: z.array(jevLabelText).min(2).max(8),
});
export const AskJevRateQuestion = z.strictObject({
  kind: z.literal('rate'),
  question: jevQuestionText,
  levels: z.array(jevLabelText).min(2).max(8),
});
export const AskJevQuestion = z.discriminatedUnion('kind', [
  AskJevYesNoQuestion,
  AskJevChooseQuestion,
  AskJevRateQuestion,
]);
export type AskJevQuestion = z.infer<typeof AskJevQuestion>;

export const AskJevRequest = z.strictObject({
  questions: z.array(AskJevQuestion).min(1).max(3),
});
export type AskJevRequest = z.infer<typeof AskJevRequest>;

const jevProbability = z.number().min(0).max(1);

export const JevYesNoAnswer = z.strictObject({
  kind: z.literal('yes-no'),
  question: z.string(),
  probability: jevProbability,
});
export const JevChooseAnswer = z.strictObject({
  kind: z.literal('choose'),
  question: z.string(),
  choice: z.string(),
  probabilities: z.record(z.string(), jevProbability),
});
export const JevRateAnswer = z.strictObject({
  kind: z.literal('rate'),
  question: z.string(),
  score: z.string(),
  probabilities: z.record(z.string(), jevProbability),
});
export const JevAnswer = z.discriminatedUnion('kind', [JevYesNoAnswer, JevChooseAnswer, JevRateAnswer]);
export type JevAnswer = z.infer<typeof JevAnswer>;

export const AskJevResponse = z.strictObject({
  answers: z.array(JevAnswer).max(3),
});
export type AskJevResponse = z.infer<typeof AskJevResponse>;

// ---- Event triage (ADR-0024): feed, decisions and applier status, read-only except TriageDecide ----

/** A feed card; unknown fields are ignored (`z.object` strips). Invalid cards are dropped by the server, not fatal. */
export const TriageCard = z.object({
  eventId: TriageEventId,
  rank: z.number().int(),
  explore: z.boolean(),
  resurfaced: z.boolean(),
  summary: z.string().max(300).default(''),
  title: z.string().max(500),
  start: isoInstant,
  end: isoInstant.nullable(),
  location: z.string().max(500),
  online: z.boolean(),
  cost: z.string().max(200),
  registration: z.object({ state: z.enum(['open', 'unknown', 'not-required']), deadline: isoInstant.nullable() }),
  aiScore: z.number().min(0).max(100),
  why: z.string().max(1000),
  category: z.string().max(100),
  scouts: z.array(z.string().max(64)).max(10),
  sourceName: z.string().max(200),
  sourceUrl: z.url().max(2000),
  calendar: z.object({
    inCalendar: z.enum(['auto', 'own', 'go']).nullable(),
    clash: z.object({ title: z.string().max(300), start: isoInstant, end: isoInstant, kind: z.enum(['go', 'own']).default('own') }).nullable(),
    freeThatEvening: z.boolean(),
  }),
});
export type TriageCard = z.infer<typeof TriageCard>;

export const TriageCheckin = z.object({ eventId: TriageEventId, title: z.string().max(300), start: isoInstant });
export type TriageCheckin = z.infer<typeof TriageCheckin>;

export const TriageResponse = z.strictObject({
  revision: commitSha,
  now: isoInstant,
  feedState: z.enum(['ok', 'absent', 'unreadable']),
  generatedAt: isoInstant.nullable(),
  cards: z.array(TriageCard).max(500),
  checkins: z.array(TriageCheckin).max(500).default([]),
  /** Cards dropped because they failed validation (shown as a small note, never fatal). */
  droppedCards: z.number().int().nonnegative(),
  droppedCheckins: z.number().int().nonnegative().default(0),
  /** Decision lines of the current and previous month, file order. `title`/`start` come from the stored card snapshot
   * (ADR-0027); responses from before that change parse with null. */
  decisions: z
    .array(z.strictObject({ decisionId: z.uuid(), eventId: TriageEventId, decision: TriageDecision, outcome: TriageOutcome.nullable().default(null), undoes: z.uuid().nullable(), at: isoInstant,
      title: z.string().max(500).nullable().default(null), start: isoInstant.nullable().default(null) }))
    .max(5000),
  applied: z.record(z.string(), z.strictObject({ status: z.enum(['applied', 'failed', 'skipped']), at: isoInstant, message: z.string().max(300) })),
  appliedUpdatedAt: isoInstant.nullable(),
});
export type TriageResponse = z.infer<typeof TriageResponse>;

// ---- Research Radar read model (ADR-0032) ----

export const RADAR_DECISIONS_DIR = 'Research/Radar/Decisions';
export const RADAR_APPLIED_PATH = 'Research/Radar/applied.json';

/** What the Read action prefers: the owner's own note, else the source link. */
export const RadarReadTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('explanation'), path: z.string().min(1).max(512) }),
  z.strictObject({ kind: z.literal('note'), path: z.string().min(1).max(512) }),
  z.strictObject({ kind: z.literal('source'), url: RadarSourceUrl }),
]);
export type RadarReadTarget = z.infer<typeof RadarReadTarget>;

export const RadarPaper = z.strictObject({
  paperId: RadarPaperId,
  rank: z.number().int().positive(),
  title: radarText(500),
  why: radarText(500, 0),
  topic: radarText(100),
  sourceUrl: RadarSourceUrl,
  sourceDate: z.iso.date(),
  badges: z.array(z.enum(['important', 'explained'])).max(2),
  read: RadarReadTarget,
});
export type RadarPaper = z.infer<typeof RadarPaper>;

export const RadarTopicCount = z.strictObject({ topic: radarText(100), count: z.number().int().nonnegative() });
export const RadarDecisionLine = z.strictObject({
  schemaVersion: z.literal(1),
  decisionId: z.uuid(),
  paperId: RadarPaperId,
  decision: RadarDecision,
  undoes: z.uuid().nullable(),
  at: isoInstant,
  card: RadarCard,
});
export type RadarDecisionLine = z.infer<typeof RadarDecisionLine>;

/** Radar decision line as served by the read model, carrying the validated monthly log it was read from. */
export const RadarDecisionLineWithMonth = RadarDecisionLine.extend({
  /** The `YYYY-MM` decision log the line came from; never the client `at` timestamp. */
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
});
export type RadarDecisionLineWithMonth = z.infer<typeof RadarDecisionLineWithMonth>;

/** Replayed Radar decision state. Authoritative append order wins, never device timestamps. */
export interface RadarDecisionState {
  readonly removed: ReadonlySet<string>;
  readonly kept: ReadonlySet<string>;
  /** For each currently kept paper, the decision ID whose applied record owns its save status. */
  readonly keepDecisionByPaper: ReadonlyMap<string, string>;
  /** Latest surviving remove/keep decision per paper, in authoritative append order. */
  readonly latestByPaper: ReadonlyMap<string, RadarDecisionLine>;
}

/**
 * Replays Remove/Keep/Undo in the order the lines were appended. Undo cancels exactly its named, earlier, same-paper
 * decision; it never erases decisions appended after that target. Unknown, future, duplicate or cross-paper Undo
 * targets are ignored by the reader (the writer refuses them).
 */
export function effectiveRadarDecisions(lines: readonly RadarDecisionLine[]): RadarDecisionState {
  interface DecisionEvent {
    readonly line: RadarDecisionLine;
    readonly index: number;
    active: boolean;
  }
  const byId = new Map<string, DecisionEvent>();
  const byPaper = new Map<string, DecisionEvent[]>();
  for (const [index, line] of lines.entries()) {
    if (line.decision === 'undo') {
      byId.set(line.decisionId, { line, index, active: false });
      continue;
    }
    const event: DecisionEvent = { line, index, active: true };
    byId.set(line.decisionId, event);
    const events = byPaper.get(line.paperId) ?? [];
    events.push(event);
    byPaper.set(line.paperId, events);
  }
  for (const [index, line] of lines.entries()) {
    if (line.decision !== 'undo' || line.undoes === null) continue;
    const target = byId.get(line.undoes);
    if (!target || target.line.decision === 'undo' || target.index >= index || target.line.paperId !== line.paperId) continue;
    target.active = false;
  }
  const removed = new Set<string>();
  const kept = new Set<string>();
  const keepDecisionByPaper = new Map<string, string>();
  const latestByPaper = new Map<string, RadarDecisionLine>();
  for (const [paperId, events] of byPaper) {
    let latest: DecisionEvent | null = null;
    for (const event of events) if (event.active) latest = event;
    if (!latest) continue;
    latestByPaper.set(paperId, latest.line);
    if (latest.line.decision === 'remove') removed.add(paperId);
    else {
      kept.add(paperId);
      keepDecisionByPaper.set(paperId, latest.line.decisionId);
    }
  }
  return { removed, kept, keepDecisionByPaper, latestByPaper };
}

export const RadarAppliedEntry = z.strictObject({
  status: z.enum(['applied', 'failed']),
  at: isoInstant,
  message: radarText(300, 0),
  /** Only accepted when it is a safe path under `Research/Library/` (ADR-0032). */
  libraryPath: z.string().max(512).nullable(),
});
export type RadarAppliedEntry = z.infer<typeof RadarAppliedEntry>;

const RadarSourceState = z.strictObject({
  state: z.enum(['ok', 'absent', 'degraded']),
  /** Usable items found in the seven-day window. */
  count: z.number().int().nonnegative(),
});

export const RadarResponse = z.strictObject({
  revision: commitSha,
  now: isoInstant,
  sources: z.strictObject({
    dailyScout: RadarSourceState,
    readingBriefs: RadarSourceState,
    importantUpdates: RadarSourceState,
    explained: RadarSourceState,
  }),
  /** The three deterministically ranked, still-eligible papers. */
  papers: z.array(RadarPaper).max(3),
  topics: z.array(RadarTopicCount).max(20),
  decisions: z.array(RadarDecisionLineWithMonth).max(5000),
  applied: z.record(z.string(), RadarAppliedEntry),
  appliedUpdatedAt: isoInstant.nullable(),
  warnings: z.array(radarText(300, 0)).max(10),
});
export type RadarResponse = z.infer<typeof RadarResponse>;

/** Server-side Radar note read header: the client sends a paper ID, never a note path. */
export const RADAR_PAPER_HEADER = 'X-VC-Paper';

export const RadarNoteRefusalCode = z.enum([
  /** The paper has no readable explanation/intake note (including when only a source link exists). */
  'missing',
  /** The allowlisted note is larger than the 1 MB guard. */
  'too-large',
  /** The allowlisted note is not valid UTF-8. */
  'encoding',
]);
export type RadarNoteRefusalCode = z.infer<typeof RadarNoteRefusalCode>;

export const RadarNoteResponse = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    /** Commit X the read was pinned to. */
    revision: commitSha,
    /** The server-resolved allowlisted note path, returned for display only; never accepted as client input. */
    path: z.string().min(1).max(512),
    blobSha,
    /** Raw Markdown. The client renders it through the same safe note renderer as linked notes. */
    markdown: z.string().max(MAX_NOTE_BYTES),
  }),
  z.strictObject({
    status: z.literal('refused'),
    revision: commitSha,
    code: RadarNoteRefusalCode,
    message: z.string(),
  }),
]);
export type RadarNoteResponse = z.infer<typeof RadarNoteResponse>;

/** Only sessions and unknown table lines, never the surrounding health note. */
export const TrainingResponse = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), revision: commitSha, blobSha, rows: z.array(TrainingRow), unknownLines: z.array(z.string()) }),
  z.strictObject({ status: z.literal('absent'), revision: commitSha }),
  z.strictObject({ status: z.literal('refused'), revision: commitSha, code: ErrorCode, message: z.string() }),
]);
export type TrainingResponse = z.infer<typeof TrainingResponse>;

/** ADR-0053: only Kinds, recognised Log rows and unknown Log lines, never the rest of the note. */
export const LearningResponse = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    revision: commitSha,
    blobSha,
    kinds: z.array(LearningKind),
    rows: z.array(LearningRow),
    unknownLines: z.array(z.string()),
  }),
  z.strictObject({ status: z.literal('absent'), revision: commitSha }),
  z.strictObject({ status: z.literal('refused'), revision: commitSha, code: ErrorCode, message: z.string() }),
]);
export type LearningResponse = z.infer<typeof LearningResponse>;

/** ADR-0062: one reflection entry; `text` is private vault text and is never logged. */
export const BookReflection = z.strictObject({ date: z.iso.date(), text: z.string() });
export type BookReflection = z.infer<typeof BookReflection>;

/**
 * ADR-0062 read model of one `Books/<Title>.md`: frontmatter fields, the latest progress line's page, and the note's
 * reflections (`[]` for a note whose shape cannot be parsed). Reflection text never leaves the reader except here.
 */
export const BookView = z.strictObject({
  title: z.string(),
  author: z.string(),
  totalPages: z.number().int(),
  currentPage: z.number().int(),
  status: z.string(),
  lastRead: z.iso.date().nullable(),
  reflections: z.array(BookReflection),
});
export type BookView = z.infer<typeof BookView>;

/** ADR-0062: every book under `Books/` (the reading queue note is never listed). */
export const BooksResponse = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), revision: commitSha, books: z.array(BookView) }),
  z.strictObject({ status: z.literal('refused'), revision: commitSha, code: ErrorCode, message: z.string() }),
]);
export type BooksResponse = z.infer<typeof BooksResponse>;

// ---- Health daily card (HC1): read-only projection of ONE fixed Apple Health export ----

/** The only health source. A constant: no client-supplied path is ever accepted. */
export const HEALTH_DAILY_CSV = 'Health/Data/Apple Health Daily.csv';
export const PHONE_SLOTS_DIR = 'Health/Data/Phone';
export const phoneSlotsPath = (month: string): string => `${PHONE_SLOTS_DIR}/Phone Slots ${month}.csv`;
export const RING_SLOTS_DIR = 'Health/Data/Ring';
export const ringSlotsPath = (month: string): string => `${RING_SLOTS_DIR}/Ring Slots ${month}.csv`;
export const HEALTH_VITALS_DAILY_CSV = 'Health/Data/Apple Health Vitals Daily.csv';

export const HealthStatus = z.enum(['ok', 'missing', 'unreadable']);
export type HealthStatus = z.infer<typeof HealthStatus>;

export const HealthMetricKey = z.enum(['steps', 'headphone_min', 'first_move', 'last_move']);
export type HealthMetricKey = z.infer<typeof HealthMetricKey>;

export const HealthCompare = z.enum(['above', 'below', 'usual', 'unknown']);
export type HealthCompare = z.infer<typeof HealthCompare>;

/**
 * One metric for the shown day: its value, the personal baseline (median over the 90 days before), how the value
 * compares, and the trailing 30-day series (oldest first) ending at the shown day. Times are minutes after 03:00
 * (behavioural day) so medians never wrap midnight. A gap or a "no data" day is `null`.
 */
export const HealthMetric = z.strictObject({
  key: HealthMetricKey,
  value: z.number().nullable(),
  baseline: z.number().nullable(),
  compare: HealthCompare,
  series: z.array(z.number().nullable()),
});
export type HealthMetric = z.infer<typeof HealthMetric>;

const slotStart = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00[+-]\d{2}:\d{2}$/);
const ringCount = z.number().int().nonnegative();
export const RingDailyRow = z.strictObject({
  date: z.iso.date(), sleepStart: slotStart.nullable(), sleepEnd: slotStart.nullable(),
  lightMin: ringCount.nullable(), deepMin: ringCount.nullable(), awakeMin: ringCount.nullable(),
  restingHr: z.number().nullable(), avgHr: z.number().nullable(), minSpo2: z.number().nullable(), avgSpo2: z.number().nullable(),
  hrvSdnnMs: z.number().nullable(), bodyTempC: z.number().nullable(),
  hrN: ringCount, spo2N: ringCount, hrvN: ringCount, tempN: ringCount, sleepN: ringCount,
});
export type RingDailyRow = z.infer<typeof RingDailyRow>;
export const RingVitals = z.strictObject({
  status: HealthStatus, row: RingDailyRow.nullable(),
  daySlots: z.union([z.literal(92), z.literal(96), z.literal(100)]).nullable(), staleDays: ringCount.nullable(),
});
export type RingVitals = z.infer<typeof RingVitals>;
export const RingSlot = z.strictObject({ start: slotStart, values: z.record(z.string(), z.number().nullable()) });
export type RingSlot = z.infer<typeof RingSlot>;
export const RingDayResponse = z.strictObject({
  revision: commitSha, now: isoInstant, today: z.iso.date(), date: z.iso.date(), status: HealthStatus,
  dayStart: slotStart, dayEnd: slotStart, daySlots: z.union([z.literal(92), z.literal(96), z.literal(100)]),
  slots: z.array(RingSlot), night: RingDailyRow.nullable(), prevDate: z.iso.date().nullable(), nextDate: z.iso.date().nullable(),
});
export type RingDayResponse = z.infer<typeof RingDayResponse>;
const ringClock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const ringSpread = z.strictObject({ midpointSdMin: ringCount.nullable(), durationSdMin: ringCount.nullable() }).nullable();
export const RingAnalysisResponse = z.strictObject({
  revision: commitSha, now: isoInstant, today: z.iso.date(), status: HealthStatus,
  firstDate: z.iso.date().nullable(), lastDate: z.iso.date().nullable(),
  coverage: z.strictObject({ days: z.array(z.strictObject({
    date: z.iso.date(), dataHours: z.number().nonnegative().nullable(), longestGapMin: ringCount.nullable(),
    metricHours: z.strictObject({ hr: z.number().nullable(), spo2: z.number().nullable(), hrv: z.number().nullable(), temp: z.number().nullable(), sleep: z.number().nullable() }),
  })), nightsMissed: ringCount.nullable() }),
  nights: z.array(z.strictObject({ date: z.iso.date(), bedtime: ringClock.nullable(), wake: ringClock.nullable(), midpoint: ringClock.nullable(), sleepMin: ringCount.nullable(), awakeMin: ringCount.nullable() })),
  spread7: ringSpread, spread14: ringSpread,
  sri7: z.strictObject({ share: z.number().min(0).max(1).nullable(), n: ringCount.nullable() }).nullable(),
  socialJetlag: z.strictObject({ shiftMin: z.number().int().nullable(), weekendNights: ringCount.nullable(), weekdayNights: ringCount.nullable() }).nullable(),
});
export type RingAnalysisResponse = z.infer<typeof RingAnalysisResponse>;
export const HealthResponse = z.strictObject({
  revision: commitSha,
  /** Server time: staleness never depends on the phone clock. */
  now: isoInstant,
  status: HealthStatus,
  /** The shown day (newest row at or before yesterday), present only when `status` is `ok`. */
  day: z.iso.date().optional(),
  /** Yesterday minus the shown day, in whole days; present only when `status` is `ok`. */
  staleDays: z.number().int().nonnegative().optional(),
  metrics: z.array(HealthMetric),
  vitals: RingVitals.optional(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

/** One calendar day of the history view. Times share the card's encoding: minutes after 03:00 (0-1439). */
export const HealthHistoryDay = z.strictObject({
  date: z.iso.date(),
  steps: z.number().nullable(),
  headphone_min: z.number().nullable(),
  first_move: z.number().nullable(),
  last_move: z.number().nullable(),
});
export type HealthHistoryDay = z.infer<typeof HealthHistoryDay>;

/**
 * History view (HC3b) over the same fixed export: every day at or before yesterday (Copenhagen), ascending by date.
 * `days` is empty unless `status` is `ok`; range chips slice it client-side.
 */
export const HealthHistoryResponse = z.strictObject({
  revision: commitSha,
  now: isoInstant,
  status: HealthStatus,
  days: z.array(HealthHistoryDay),
});
export type HealthHistoryResponse = z.infer<typeof HealthHistoryResponse>;

// ---- Character projection (GAM1): a derived, read-only view. Markdown/Git stay authoritative (ADR-0060). ----

export const GameAchievementProgress = z.strictObject({ current: z.number(), target: z.number() });

export const GameAchievement = z.strictObject({
  id: z.string(),
  name: z.string(),
  category: z.string(),
  type: z.enum(['one-off', 'counter', 'chain', 'meta', 'hidden', 'feat']),
  points: z.number(),
  earned: z.boolean(),
  earnedDate: z.iso.date().nullable(),
  visible: z.boolean(),
  locked: z.boolean(),
  lockedReason: z.string().nullable(),
  chain: z.string().nullable(),
  tier: z.number().int().nullable(),
  progress: GameAchievementProgress.nullable(),
});
export type GameAchievement = z.infer<typeof GameAchievement>;

export const GameProfession = z.strictObject({
  id: z.string(),
  name: z.string(),
  xp: z.number(),
  skill: z.number().int(),
  rank: z.string(),
  title: z.string(),
});
export type GameProfession = z.infer<typeof GameProfession>;

export const GameCharacter = z.strictObject({
  rulesVersion: z.number().int(),
  xp: z.number(),
  level: z.number().int(),
  levelXp: z.number(),
  levelCost: z.number(),
  restedXp: z.number(),
  title: z.string(),
  professions: z.array(GameProfession),
  achievements: z.array(GameAchievement),
  feats: z.array(GameAchievement),
  points: z.strictObject({ total: z.number(), byCategory: z.record(z.string(), z.number()) }),
  skippedRecords: z.number().int().nonnegative(),
});
export type GameCharacter = z.infer<typeof GameCharacter>;

/** A Journey step milestone: points, never XP. `earnedDate` is the real day the running total crossed the threshold. */
export const GameStepMilestone = z.strictObject({
  id: z.string(),
  name: z.string(),
  category: z.string(),
  points: z.number(),
  ladder: z.enum(['lifetime', 'yearly']),
  target: z.number().int().positive(),
  earnedDate: z.iso.date(),
  year: z.number().int().nullable(),
});

export const GameStepMilestones = z.strictObject({
  earned: z.array(GameStepMilestone),
  next: z.strictObject({ id: z.string(), name: z.string(), current: z.number(), target: z.number().int().positive() }),
  retroactiveSummary: z.strictObject({ count: z.number().int().nonnegative(), firstYear: z.number().int() }).nullable(),
});

/**
 * The live tuning rules (a read-only projection of the Worker's `characterConfig`). GAM1-B prints these on the
 * "How XP works" page so the copy cannot drift from the config; a rule edit reaches the screen through this field.
 */
export const GameRuleSource = z.strictObject({
  id: z.string(),
  profession: z.string(),
  enabled: z.boolean(),
  baseXp: z.number(),
  dailyCap: z.number().int(),
  minutes: z.strictObject({ after: z.number(), step: z.number(), xp: z.number(), maxBonus: z.number() }).nullable(),
  overdue: z.strictObject({ days: z.number(), xp: z.number(), dailyCap: z.number().int() }).nullable(),
});
export type GameRuleSource = z.infer<typeof GameRuleSource>;

export const GameRules = z.strictObject({
  rulesVersion: z.number().int(),
  professions: z.array(z.strictObject({ id: z.string(), name: z.string() })),
  sources: z.array(GameRuleSource),
  skill: z.strictObject({ max: z.number().int(), baseCost: z.number(), step: z.number() }),
  ranks: z.array(z.strictObject({ skill: z.number().int(), name: z.string(), title: z.string() })),
  level: z.strictObject({ min: z.number().int(), max: z.number().int(), baseCost: z.number(), costStep: z.number() }),
  rested: z.strictObject({ perDay: z.number(), max: z.number(), multiplier: z.number() }),
  titles: z.array(z.strictObject({ level: z.number().int(), title: z.string() })),
});
export type GameRules = z.infer<typeof GameRules>;

/**
 * ADR-0064 reward feedback. A separate top-level field on purpose: the nested Character objects are strict, so new
 * fields there would make an installed older client reject the whole read, while it strips unknown top-level keys.
 */
export const GameFeedback = z.strictObject({
  /** Critical awards so far; the phone diffs two reads to announce a new one. */
  criticals: z.number().int().nonnegative(),
  critical: z.strictObject({ every: z.number().int().nonnegative(), multiplier: z.number() }),
  /** Keyed by achievement id. Hidden achievements appear only once earned. */
  achievements: z.record(z.string(), z.strictObject({
    /** What it asks, one sentence: "Complete 10 tasks." */
    description: z.string(),
    /** What earned it: "Completing a task"; null while unearned. */
    earnedBy: z.string().nullable(),
  })),
});
export type GameFeedback = z.infer<typeof GameFeedback>;

/**
 * ADR-0067: one record as the engine reads it (no notes, scores or measurements). The phone adds a just-made action
 * to these and runs the same engine, so XP shows the moment you tap instead of after the commit reaches GitHub.
 */
export const GameRecordWire = z.strictObject({
  source: z.string(),
  date: z.string(),
  type: z.string().optional(),
  duration: z.string().optional(),
  kind: z.string().optional(),
  minutes: z.string().optional(),
  topic: z.string().optional(),
  id: z.string().optional(),
  overdueDays: z.number().optional(),
});
export type GameRecordWire = z.infer<typeof GameRecordWire>;

export const GameResponse = z.strictObject({
  revision: commitSha,
  now: isoInstant,
  character: GameCharacter,
  /** The live rules the Character was computed with; the "How XP works" page renders these, not hard-coded copy. */
  rules: GameRules,
  /** Null when the health read failed; named in `unavailable` then, never shown as zero. */
  stepMilestones: GameStepMilestones.nullable(),
  /** Named sources that failed to read: `training`, `learning`, `library`, `tasks`, `health`. */
  unavailable: z.array(z.string()),
  /** Optional so a new client still reads an older Worker during a rollout. */
  feedback: GameFeedback.optional(),
  /** ADR-0067: the records the Character was computed from, and the zone their dates are in. Optional for rollout. */
  records: z.array(GameRecordWire).optional(),
  timeZone: z.string().optional(),
});
export type GameResponse = z.infer<typeof GameResponse>;
export * from './dashboard.ts';
export * from './weather.ts';
export * from './week-runway.ts';
export * from './leaderboard.ts';
export * from './power.ts';
export * from './sky.ts';
export * from './barometer.ts';
export * from './sun.ts';
export * from './monitors.ts';
