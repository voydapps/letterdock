// Every wait of the connection logic in one place, with an injectable clock. Tests replace single
// values or the timers; the app always uses the defaults.
import { backoffDelayMs } from './syncDiff';

const SEC = 1000;
const MIN = 60 * SEC;

export type TimerHandle = unknown;
/** setTimeout / clearTimeout, replaceable by a fake clock. */
export interface Timers {
  set(fn: () => void, ms: number): TimerHandle;
  clear(t: TimerHandle): void;
}

/** setTimeout runs at once when it should wait longer than this (24 days), for example after the clock was set back. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, Math.min(ms, MAX_TIMEOUT_MS)),
  clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

export interface ConnTimings {
  timers: Timers;
  rand: () => number;

  /** How often a session looks whether a poll is due. */
  tickMs: number;
  /** Inbox poll while IDLE is healthy: only a safety net, each poll costs a new TLS + LOGIN. */
  pollIdleMs: number;
  /** Inbox poll when the server has no IDLE. */
  pollNoIdleMs: number;
  /** Inbox poll of an account over the global IDLE budget. */
  pollNoBudgetMs: number;
  pollOthersMs: number;
  watchdogMs: number;
  /** A work command without any byte in either direction for this long is given up (real time). */
  workSilenceMs: number;
  /** The same for the IDLE connection; it is quiet by design, so this is how often it gets a NOOP. */
  idleSilenceMs: number;
  /** An unused work connection closes after this long (longer without IDLE, so a poll can reuse it). */
  workIdleCloseMs: number;
  workIdleCloseNoIdleMs: number;
  /**
   * After the user opened a message, one unused work connection stays this long instead, so the next open
   * needs no new login. (Shorter than the 5 minutes after which some routers forget a quiet connection.)
   */
  workKeepMs: number;
  /**
   * A work connection that was unused for `afterMs` is asked before the next job. (A dead one would keep the
   * job waiting for `workSilenceMs`.) The user waits: no answer within `checkMs`, and a new one is opened as
   * well; when that fails, the old one has `graceMs` more. A sync or background job gives the old one both
   * times, and only then opens a new one: no login more than before.
   */
  workRest: { afterMs: number; checkMs: number; graceMs: number };

  /** Background work leaves one connection free for the user. A step that takes longer than this lets others go on. */
  backgroundLongMs: number;

  /**
   * The server sends nothing for this long while the user waits. A message is asked for on a second work
   * connection too (never more than the limit allows), and the first answer counts. For anything else the main
   * connection is asked: no answer within `aliveTimeoutMs`, and all of them are replaced.
   */
  openSilenceMs: number;
  /**
   * A read of the user (a search, "load more", a click on a folder) got nothing for this long, and the main
   * connection still answers: only its own connection is dead. It is ended, and the read is done again, once.
   * Also when a click has no place: a sync or background job that got nothing for this long gives its own back.
   */
  readSilenceMs: number;

  /** Wait before the first reconnect after a connection that worked was lost. */
  lostRetryMs: number;
  /** Wait before try number `attempt` when the server cannot be reached. */
  backoffMs: (attempt: number, rand: () => number) => number;
  /** Waits after a "busy, try again later" answer to a login (the last one repeats). */
  busyDelaysMs: number[];
  /** A refused password is tried once more after this long before the user is asked to sign in. */
  authConfirmMs: number;
  /** Waits between tries while the account asks the user to sign in again (the last one repeats). */
  authRetryMs: number[];
  /**
   * No login sooner than this after a refused one, whatever asks for it (lockout protection).
   * `auto` = resume, unlock, network; `user` = Retry or Sync now.
   */
  authGapMs: { auto: number; user: number };
  busyGapMs: { auto: number; user: number };
  /**
   * Refused logins per `ms`, for all reasons together: per account, per server (all accounts on it
   * share our IP address), and per server of a big provider (those count per account).
   */
  authBudget: { max: number; ms: number; maxPerHost: number; maxPerBigProvider: number };
  /** When the second try after a first refusal is further away than this, the user is asked at once. */
  confirmMaxMs: number;

  /** A connection must be signed in, with the INBOX open, within this time. */
  loginTimeoutMs: number;
  /** Resume, network return, Retry: a connection attempt older than this is given up for a new one. */
  staleAttemptMs: number;

  /** After sleep: an IDLE connection that does not answer within this time is replaced. */
  aliveTimeoutMs: number;
  /** The same for the regular watchdog, and after a work connection went silent: a slow server is not dead. */
  watchdogTimeoutMs: number;
  /** Waits before a failed Inbox sync or folder discovery is tried again (the last one repeats). */
  recheckMs: number[];
  /** Accounts connect one after the other: `staggerMs` apart plus a random part up to `jitterMs`. */
  staggerMs: number;
  jitterMs: number;
}

export const DEFAULT_TIMINGS: ConnTimings = {
  timers: realTimers,
  rand: Math.random,
  tickMs: 30 * SEC,
  pollIdleMs: 10 * MIN,
  pollNoIdleMs: MIN,
  pollNoBudgetMs: 5 * MIN,
  pollOthersMs: 10 * MIN,
  watchdogMs: 10 * MIN,
  workSilenceMs: 90 * SEC,
  idleSilenceMs: 5 * MIN,
  workIdleCloseMs: MIN,
  workIdleCloseNoIdleMs: 150 * SEC,
  workKeepMs: 4 * MIN,
  workRest: { afterMs: 3 * SEC, checkMs: 5 * SEC, graceMs: 10 * SEC },
  backgroundLongMs: 5 * SEC,
  openSilenceMs: 5 * SEC,
  readSilenceMs: 20 * SEC, // (more than openSilenceMs + aliveTimeoutMs: a dead line is found first)
  lostRetryMs: SEC,
  backoffMs: backoffDelayMs,
  busyDelaysMs: [30 * SEC, MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN],
  authConfirmMs: 5 * SEC,
  authRetryMs: [15 * MIN, 60 * MIN],
  authGapMs: { auto: 5 * MIN, user: 30 * SEC },
  busyGapMs: { auto: 30 * SEC, user: 5 * SEC },
  authBudget: { max: 4, ms: 15 * MIN, maxPerHost: 4, maxPerBigProvider: 20 },
  confirmMaxMs: MIN,
  loginTimeoutMs: 40 * SEC,
  staleAttemptMs: 15 * SEC,
  aliveTimeoutMs: 10 * SEC,
  watchdogTimeoutMs: 40 * SEC,
  recheckMs: [5 * SEC, 30 * SEC, MIN, 2 * MIN, 5 * MIN],
  staggerMs: 200,
  jitterMs: 300,
};

/** Entry `i` of a list of waits; the last one repeats. */
export const stepOf = (list: readonly number[], i: number): number =>
  list[Math.min(i, list.length - 1)] ?? 0;
