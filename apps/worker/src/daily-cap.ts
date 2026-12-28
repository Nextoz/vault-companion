// ADR-0073: a daily cap on paid AI calls, shared by every Worker isolate through the existing KV namespace.
// KV holds only the UTC day and a count. Without KV, or when it fails, the cap still holds within this isolate.
// KV is eventually consistent and has no atomic increment, so near-simultaneous calls may pass a few over the limit.
import type { LeaderboardKv } from './leaderboard-storage.ts';

export interface DailyCap {
  allow(): boolean | Promise<boolean>;
}

export interface DailyCapOptions {
  readonly name: string;
  readonly limit: number;
  readonly now?: (() => number) | undefined;
  readonly kv?: LeaderboardKv | undefined;
}

function storedCount(raw: unknown, day: string): number {
  if (typeof raw !== 'object' || raw === null || !('day' in raw) || !('used' in raw) || raw.day !== day) return 0;
  return typeof raw.used === 'number' && Number.isInteger(raw.used) && raw.used > 0 ? raw.used : 0;
}

export function createDailyCap({ name, limit, now = Date.now, kv }: DailyCapOptions): DailyCap {
  const key = `ai-daily-cap:${name}`;
  let day = '';
  let used = 0;
  return {
    async allow(): Promise<boolean> {
      const today = new Date(now()).toISOString().slice(0, 10);
      if (today !== day) {
        day = today;
        used = 0;
      }
      if (used >= limit) return false;
      used += 1; // Counted before the first await, so parallel calls in this isolate cannot share a slot.
      if (!kv) return true;
      try {
        const stored = storedCount(await kv.get(key, 'json'), today);
        if (stored >= limit) {
          if (day === today) used = limit;
          return false;
        }
        const total = Math.max(used, stored + 1);
        if (day === today) used = total;
        await kv.put(key, JSON.stringify({ day: today, used: total }));
      } catch {
        // KV is unavailable: this isolate's own count still applies.
      }
      return true;
    },
  };
}
