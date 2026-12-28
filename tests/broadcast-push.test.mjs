/**
 * Broadcast push dispatcher — scripts/lib/broadcast-push.cjs.
 *
 * Unlike the relay scripts (runtime side-effect modules with no exports, tested
 * by source-grep in tests/notification-relay-*.test.mjs), this module is a pure
 * factory, so everything below drives the real code with fakes for Redis, fetch
 * and the clock.
 *
 * The invariant every test here defends: a broadcast reaches the entire install
 * base and cannot be recalled, so each guard must fail CLOSED.
 *
 * Run: node --test tests/broadcast-push.test.mjs
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const {
  createBroadcastPushDispatcher,
  audienceForLevel,
  normalizeHeadline,
  dedupHash,
  hourBucket,
  APP_DEFAULT_PRIORITY,
  BODY_MAX_CHARS,
} = require('../scripts/lib/broadcast-push.cjs');

const aisRelaySrc = readFileSync(resolve(__dirname, '..', 'scripts', 'ais-relay.cjs'), 'utf-8');
// The send endpoint is a thin page over lib/push/send.ts (shared with the admin
// panel), lib/push/bearer.ts (shared with /api/push/record) and the audience
// filter in lib/notificationInbox.ts; the contract holds for them together.
const sendEndpointSrc = (() => {
  try {
    const landing = resolve(__dirname, '..', '..', 'monitor-landing-web');
    return ['pages/api/push/send.ts', 'lib/push/send.ts', 'lib/push/bearer.ts', 'lib/notificationInbox.ts']
      .map((file) => readFileSync(resolve(landing, file), 'utf-8'))
      .join('\n');
  } catch {
    return null; // sibling repo not checked out — those tests self-skip
  }
})();
const apnsLibSrc = (() => {
  try {
    return readFileSync(resolve(__dirname, '..', '..', 'monitor-landing-web', 'lib', 'apns.ts'), 'utf-8');
  } catch {
    return null;
  }
})();

// ── Fakes ─────────────────────────────────────────────────────────────────────

function fakeRedis({ failWith = null } = {}) {
  const store = new Map();
  const deleted = [];
  return {
    store,
    deleted,
    async setNx(key, value, ttl) {
      if (failWith) return failWith;
      if (store.has(key)) return 'duplicate';
      store.set(key, { value, ttl });
      return 'new';
    },
    async del(key) {
      deleted.push(key);
      store.delete(key);
      return 1;
    },
    async getJson(key) {
      if (failWith) return { ok: false };
      return { ok: true, value: store.has(key) ? store.get(key).value : null };
    },
    async setJson(key, value, ttl) {
      if (failWith) return false;
      store.set(key, { value, ttl });
      return true;
    },
  };
}

function fakeFetch({ status = 200, json = { matched: 42, sent: 42, nextCursor: null }, throws = null } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (throws) throw throws;
    return { status, json: async () => json };
  };
  fn.calls = calls;
  return fn;
}

/** Replays a scripted sequence of responses, one per call. */
function scriptedFetch(steps) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const step = steps[calls.length - 1];
    if (!step) throw new Error(`unexpected call #${calls.length}`);
    if (step.throws) throw step.throws;
    return { status: step.status ?? 200, json: async () => step.json ?? {} };
  };
  fn.calls = calls;
  return fn;
}

const BASE_ENV = {
  BROADCAST_PUSH_ENABLED: '1',
  BROADCAST_PUSH_DRY_RUN: '0',
  PUSH_ADMIN_SECRET: 'test-secret',
  BROADCAST_PUSH_BASE_URL: 'https://example.test',
  BROADCAST_PUSH_MIN_LEVEL: 'high',
};

function makeDispatcher(envOverrides = {}, deps = {}) {
  const redis = deps.redis ?? fakeRedis();
  const fetchImpl = deps.fetchImpl ?? fakeFetch();
  const silent = { log: () => {}, warn: () => {} };
  const dispatcher = createBroadcastPushDispatcher({
    env: { ...BASE_ENV, ...envOverrides },
    redis,
    fetchImpl,
    log: silent,
    now: deps.now ?? (() => 1_800_000_000_000),
    translate: deps.translate,
    judge: deps.judge,
  });
  return { dispatcher, redis, fetchImpl };
}

const CRITICAL = { title: 'Major strike reported near the strait', level: 'critical', link: 'https://n.test/a', source: 'Reuters' };
/** Routine flow: a corroborated `high`. Critical is exempt from the gap and hourly cap. */
const ROUTINE = { ...CRITICAL, level: 'high', sources: 2 };

// ── Audience mapping ──────────────────────────────────────────────────────────

describe('audienceForLevel — device threshold, not event severity', () => {
  it('critical reaches every threshold, including users who asked for critical-only', () => {
    assert.deepEqual([...audienceForLevel('critical')], ['high', 'medium', 'low']);
  });

  it('high skips the critical-only cohort', () => {
    assert.deepEqual([...audienceForLevel('high')], ['medium', 'low']);
    assert.ok(!audienceForLevel('high').includes('high'), 'a "high" device asked for critical events ONLY');
  });

  it('medium reaches only the all-breaking-news cohort', () => {
    assert.deepEqual([...audienceForLevel('medium')], ['low']);
  });

  it('low and info never broadcast', () => {
    assert.deepEqual([...audienceForLevel('low')], []);
    assert.deepEqual([...audienceForLevel('info')], []);
    assert.deepEqual([...audienceForLevel(undefined)], []);
  });

  it('is case- and whitespace-insensitive', () => {
    assert.deepEqual([...audienceForLevel(' CRITICAL ')], ['high', 'medium', 'low']);
  });
});

// ── Headline handling ─────────────────────────────────────────────────────────

describe('normalizeHeadline', () => {
  it('collapses whitespace', () => {
    assert.equal(normalizeHeadline('  a\n\tb   c '), 'a b c');
  });

  it('truncates to the APNs banner budget with an ellipsis', () => {
    const out = normalizeHeadline('x'.repeat(500));
    assert.equal(out.length, BODY_MAX_CHARS);
    assert.ok(out.endsWith('…'));
  });

  it('leaves a short headline untouched', () => {
    assert.equal(normalizeHeadline('Short one'), 'Short one');
  });
});

describe('dedupHash', () => {
  it('collapses casing and punctuation so one story cannot blast twice', () => {
    assert.equal(dedupHash('Strike Near Hormuz!'), dedupHash('strike near hormuz'));
  });

  it('separates genuinely different stories', () => {
    assert.notEqual(dedupHash('Strike near Hormuz'), dedupHash('Strike near Taiwan'));
  });

  it('ignores the level, so a re-classification does not earn a second push', () => {
    // The level is not an input at all — same title, same key.
    assert.equal(dedupHash('Story A'), dedupHash('Story A'));
  });
});

describe('hourBucket', () => {
  it('advances once per wall-clock hour', () => {
    assert.equal(hourBucket(3_600_000) - hourBucket(0), 1);
    assert.equal(hourBucket(3_599_999), hourBucket(0));
  });
});

// ── Arming ────────────────────────────────────────────────────────────────────

describe('arming', () => {
  it('is a no-op when BROADCAST_PUSH_ENABLED is unset', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({ BROADCAST_PUSH_ENABLED: undefined });
    const r = await dispatcher.observe(CRITICAL);
    assert.equal(r.action, 'disabled');
    assert.equal(fetchImpl.calls.length, 0);
  });

  it('is inert without PUSH_ADMIN_SECRET even when armed', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({ PUSH_ADMIN_SECRET: undefined });
    const r = await dispatcher.observe(CRITICAL);
    assert.equal(r.action, 'disabled');
    assert.equal(fetchImpl.calls.length, 0);
  });

  it('defaults to dry-run when BROADCAST_PUSH_DRY_RUN is unset', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({ BROADCAST_PUSH_DRY_RUN: undefined });
    const r = await dispatcher.observe(CRITICAL);
    assert.equal(r.action, 'dry-run');
    assert.equal(fetchImpl.calls[0].body.dryRun, true, 'dry-run must be the default posture');
  });

  it('only leaves dry-run for the exact string "0"', async () => {
    for (const value of ['false', 'no', '', 'off']) {
      const { dispatcher, fetchImpl } = makeDispatcher({ BROADCAST_PUSH_DRY_RUN: value });
      await dispatcher.observe(CRITICAL);
      assert.equal(fetchImpl.calls[0].body.dryRun, true, `"${value}" must not arm a live send`);
    }
  });
});

// ── Level gate ────────────────────────────────────────────────────────────────

describe('BROADCAST_PUSH_MIN_LEVEL', () => {
  it('is inert by default, so the user\'s own priority decides', async () => {
    // The relay hook only ever emits critical|high, so a default of `high`
    // means this global floor never overrides AUDIENCE_BY_LEVEL.
    const { dispatcher, fetchImpl } = makeDispatcher({ BROADCAST_PUSH_MIN_LEVEL: undefined });
    assert.equal((await dispatcher.observe({ ...CRITICAL, level: 'high', sources: 2 })).action, 'sent');
    assert.deepEqual(fetchImpl.calls[0].body.audience.priority, ['medium', 'low'],
      'a high story reaches everyone EXCEPT the critical-only cohort');
  });

  it('an unrecognised value falls back to the inert default, not to a brake', async () => {
    const { dispatcher } = makeDispatcher({ BROADCAST_PUSH_MIN_LEVEL: 'everything' });
    assert.equal((await dispatcher.observe({ ...CRITICAL, level: 'high', sources: 2 })).action, 'sent');
  });

  it('can still be raised to critical as a deliberate temporary brake', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({ BROADCAST_PUSH_MIN_LEVEL: 'critical' });
    assert.equal((await dispatcher.observe({ ...CRITICAL, level: 'high' })).action, 'skipped');
    assert.equal(fetchImpl.calls.length, 0);
    assert.equal((await dispatcher.observe(CRITICAL)).action, 'sent');
  });

  it('drops empty titles', async () => {
    const { dispatcher } = makeDispatcher();
    assert.equal((await dispatcher.observe({ ...CRITICAL, title: '   ' })).action, 'skipped');
  });
});

// ── Dedup, gap and cap all fail closed ────────────────────────────────────────

describe('dedup', () => {
  it('sends once and suppresses the repeat', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher();
    assert.equal((await dispatcher.observe(CRITICAL)).action, 'sent');
    assert.equal((await dispatcher.observe(CRITICAL)).action, 'suppressed');
    assert.equal(fetchImpl.calls.length, 1);
  });

  it('suppresses when Redis is unreachable — a duplicate blast is worse than a miss', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({}, { redis: fakeRedis({ failWith: 'error' }) });
    const r = await dispatcher.observe(CRITICAL);
    assert.equal(r.action, 'suppressed');
    assert.match(r.reason, /dedup unavailable/);
    assert.equal(fetchImpl.calls.length, 0);
  });

  it('suppresses when Redis is disabled entirely', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({}, { redis: fakeRedis({ failWith: 'disabled' }) });
    assert.equal((await dispatcher.observe(CRITICAL)).action, 'suppressed');
    assert.equal(fetchImpl.calls.length, 0);
  });

  it('does not burn the min-gap window on a duplicate', async () => {
    const { dispatcher, redis } = makeDispatcher({ BROADCAST_PUSH_MIN_GAP_S: '900' });
    await dispatcher.observe(CRITICAL);
    redis.store.delete('wm:broadcast-push:v1:gap'); // simulate the gap expiring
    await dispatcher.observe(CRITICAL);             // same story again
    // A fresh story must still be able to claim the gap.
    const r = await dispatcher.observe({ ...CRITICAL, title: 'A different story entirely' });
    assert.equal(r.action, 'sent');
  });
});

describe('min-gap', () => {
  it('suppresses a second distinct story inside the window', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({ BROADCAST_PUSH_MIN_GAP_S: '900' });
    assert.equal((await dispatcher.observe(ROUTINE)).action, 'sent');
    const r = await dispatcher.observe({ ...ROUTINE, title: 'Second unrelated story' });
    assert.equal(r.action, 'suppressed');
    assert.match(r.reason, /min-gap/);
    assert.equal(fetchImpl.calls.length, 1);
  });

  it('is skippable with 0 for a controlled backfill', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({ BROADCAST_PUSH_MIN_GAP_S: '0', BROADCAST_PUSH_HOURLY_CAP: '5' });
    await dispatcher.observe(CRITICAL);
    await dispatcher.observe({ ...CRITICAL, title: 'Second unrelated story' });
    assert.equal(fetchImpl.calls.length, 2);
  });
});

describe('hourly cap', () => {
  it('stops at the configured number of broadcasts per wall-clock hour', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({
      BROADCAST_PUSH_MIN_GAP_S: '0',
      BROADCAST_PUSH_HOURLY_CAP: '2',
    });
    assert.equal((await dispatcher.observe({ ...ROUTINE, title: 'Story one' })).action, 'sent');
    assert.equal((await dispatcher.observe({ ...ROUTINE, title: 'Story two' })).action, 'sent');
    const third = await dispatcher.observe({ ...ROUTINE, title: 'Story three' });
    assert.equal(third.action, 'suppressed');
    assert.match(third.reason, /hourly cap/);
    assert.equal(fetchImpl.calls.length, 2);
  });

  it('refills on the next hour bucket', async () => {
    let clock = 1_800_000_000_000;
    const redis = fakeRedis();
    const fetchImpl = fakeFetch();
    const { dispatcher } = makeDispatcher(
      { BROADCAST_PUSH_MIN_GAP_S: '0', BROADCAST_PUSH_HOURLY_CAP: '1' },
      { redis, fetchImpl, now: () => clock },
    );
    assert.equal((await dispatcher.observe({ ...ROUTINE, title: 'Story one' })).action, 'sent');
    assert.equal((await dispatcher.observe({ ...ROUTINE, title: 'Story two' })).action, 'suppressed');
    clock += 3_600_000;
    assert.equal((await dispatcher.observe({ ...ROUTINE, title: 'Story three' })).action, 'sent');
  });
});

// ── Payload contract with pages/api/push/send.ts and PushRoute.swift ──────────

describe('payload', () => {
  let body;
  beforeEach(async () => {
    const { dispatcher, fetchImpl } = makeDispatcher();
    await dispatcher.observe(CRITICAL);
    body = fetchImpl.calls[0].body;
  });

  it('targets the audience for the level', () => {
    assert.deepEqual(body.audience.priority, ['high', 'medium', 'low']);
    assert.equal(body.audience.includeUnsetPriority, true, 'critical includes the iOS default cohort');
  });

  it('does not claim unset-priority devices for a level the default cohort did not ask for', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({ BROADCAST_PUSH_MIN_LEVEL: 'medium' });
    await dispatcher.observe({ ...CRITICAL, level: 'medium' });
    const sent = fetchImpl.calls[0].body;
    assert.deepEqual(sent.audience.priority, ['low']);
    assert.equal(
      sent.audience.includeUnsetPriority, false,
      `unset priority means ${APP_DEFAULT_PRIORITY}, which a medium event does not reach`,
    );
  });

  it('carries an article route matching PushRoute.init?(userInfo:)', () => {
    assert.deepEqual(body.route, { type: 'article', url: 'https://n.test/a', title: CRITICAL.title });
  });

  it('omits the route entirely when there is no link', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher();
    await dispatcher.observe({ ...CRITICAL, link: '' });
    assert.equal('route' in fetchImpl.calls[0].body, false, 'PushRoute returns nil for an article route with no url');
  });

  it('uses the collapse id to coalesce a repeat of the same story on the lock screen', () => {
    assert.equal(body.collapseId, dedupHash(CRITICAL.title));
    assert.ok(body.collapseId.length <= 64, 'APNs truncates apns-collapse-id at 64 bytes');
  });

  it('sends the source as the subtitle and the headline as the body', () => {
    assert.equal(body.alert.body, CRITICAL.title);
    assert.equal(body.alert.subtitle, 'Reuters');
    assert.equal(body.alert.title.en, 'WORLD ALERT');
  });

  it('omits the subtitle when the source is unknown', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher();
    await dispatcher.observe({ ...CRITICAL, source: '' });
    assert.equal('subtitle' in fetchImpl.calls[0].body.alert, false);
  });

  it('routes to the sandbox host only when APNS_ENVIRONMENT says so', async () => {
    const prod = makeDispatcher();
    await prod.dispatcher.observe(CRITICAL);
    assert.equal(prod.fetchImpl.calls[0].body.sandbox, false);

    const sand = makeDispatcher({ APNS_ENVIRONMENT: 'sandbox' });
    await sand.dispatcher.observe(CRITICAL);
    assert.equal(sand.fetchImpl.calls[0].body.sandbox, true);
  });
});

describe('request', () => {
  it('posts to /api/push/send with the bearer secret', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher();
    await dispatcher.observe(CRITICAL);
    const call = fetchImpl.calls[0];
    assert.equal(call.url, 'https://example.test/api/push/send');
    assert.equal(call.init.headers.Authorization, 'Bearer test-secret');
    assert.equal(call.init.method, 'POST');
  });

  it('strips a trailing slash from the configured base url', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({ BROADCAST_PUSH_BASE_URL: 'https://example.test///' });
    await dispatcher.observe(CRITICAL);
    assert.equal(fetchImpl.calls[0].url, 'https://example.test/api/push/send');
  });
});

// ── Paging: what keeps the Vercel wall-clock ceiling out of the picture ───────

describe('paging', () => {
  it('follows nextCursor until the endpoint stops handing one back', async () => {
    const fetchImpl = scriptedFetch([
      { json: { matched: 5000, sent: 4990, nextCursor: 'aaa' } },
      { json: { matched: 5000, sent: 5000, nextCursor: 'bbb' } },
      { json: { matched: 1200, sent: 1200, nextCursor: null } },
    ]);
    const { dispatcher } = makeDispatcher({}, { fetchImpl });
    const r = await dispatcher.observe(CRITICAL);

    assert.equal(r.action, 'sent');
    assert.equal(r.pages, 3);
    assert.equal(r.matched, 11_200, 'counts accumulate across pages');
    assert.equal(r.sent, 11_190);
    assert.equal(r.complete, true);
  });

  it('passes the previous cursor as audience.after and omits it on page 1', async () => {
    const fetchImpl = scriptedFetch([
      { json: { matched: 1, sent: 1, nextCursor: 'cursor-1' } },
      { json: { matched: 1, sent: 1, nextCursor: null } },
    ]);
    const { dispatcher } = makeDispatcher({}, { fetchImpl });
    await dispatcher.observe(CRITICAL);

    assert.equal('after' in fetchImpl.calls[0].body.audience, false, 'page 1 starts at the beginning');
    assert.equal(fetchImpl.calls[1].body.audience.after, 'cursor-1');
  });

  it('keeps the rest of the audience filter identical on every page', async () => {
    const fetchImpl = scriptedFetch([
      { json: { matched: 1, sent: 1, nextCursor: 'c1' } },
      { json: { matched: 1, sent: 1, nextCursor: null } },
    ]);
    const { dispatcher } = makeDispatcher({}, { fetchImpl });
    await dispatcher.observe(CRITICAL);

    const [first, second] = fetchImpl.calls.map((c) => c.body);
    assert.deepEqual(second.audience.priority, first.audience.priority);
    assert.equal(second.audience.includeUnsetPriority, first.audience.includeUnsetPriority);
    assert.equal(second.collapseId, first.collapseId);
    assert.deepEqual(second.alert, first.alert);
  });

  it('sends a single page without a second call when there is no cursor', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher();
    const r = await dispatcher.observe(CRITICAL);
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(r.pages, 1);
  });

  it('stops at BROADCAST_PUSH_MAX_PAGES and reports the run as incomplete', async () => {
    const fetchImpl = scriptedFetch([
      { json: { matched: 10, sent: 10, nextCursor: 'c1' } },
      { json: { matched: 10, sent: 10, nextCursor: 'c2' } },
      { json: { matched: 10, sent: 10, nextCursor: 'c3' } },
    ]);
    const { dispatcher } = makeDispatcher({ BROADCAST_PUSH_MAX_PAGES: '2' }, { fetchImpl });
    const r = await dispatcher.observe(CRITICAL);

    assert.equal(fetchImpl.calls.length, 2, 'must not keep paging past the guard');
    assert.equal(r.complete, false, 'a truncated run must not report as complete');
    assert.equal(r.matched, 20);
  });

  it('does not claim completion when the endpoint truncated with no resume cursor', async () => {
    const fetchImpl = scriptedFetch([
      { json: { matched: 0, sent: 0, truncated: true, remaining: 5000, nextCursor: null } },
    ]);
    const { dispatcher } = makeDispatcher({}, { fetchImpl });
    const r = await dispatcher.observe(CRITICAL);
    assert.equal(r.action, 'sent');
    assert.equal(r.complete, false, 'no forward progress must not read as audience exhausted');
  });

  it('follows the cursor in dry-run too, so the matched count is the real audience size', async () => {
    const fetchImpl = scriptedFetch([
      { json: { dryRun: true, matched: 5000, nextCursor: 'c1' } },
      { json: { dryRun: true, matched: 300, nextCursor: null } },
    ]);
    const { dispatcher } = makeDispatcher({ BROADCAST_PUSH_DRY_RUN: undefined }, { fetchImpl });
    const r = await dispatcher.observe(CRITICAL);
    assert.equal(r.action, 'dry-run');
    assert.equal(r.matched, 5300);
  });
});

describe('paging failure', () => {
  it('releases the guards when page 1 itself fails — nothing went out', async () => {
    const redis = fakeRedis();
    const fetchImpl = scriptedFetch([{ status: 401, json: {} }]);
    const { dispatcher } = makeDispatcher({}, { redis, fetchImpl });
    const r = await dispatcher.observe(CRITICAL);
    assert.equal(r.pages, 0);
    assert.ok(redis.deleted.length > 0, 'a retry is safe and desirable here');
  });

  it('KEEPS the guards when a later page fails — those devices already have it', async () => {
    const redis = fakeRedis();
    const fetchImpl = scriptedFetch([
      { json: { matched: 5000, sent: 5000, nextCursor: 'c1' } },
      { status: 500, json: {} },
    ]);
    const { dispatcher } = makeDispatcher({}, { redis, fetchImpl });
    const r = await dispatcher.observe(CRITICAL);

    assert.equal(r.action, 'error');
    assert.equal(r.pages, 1);
    assert.equal(r.matched, 5000, 'the partial reach is reported, not swallowed');
    assert.equal(redis.deleted.length, 0, 'releasing here would re-blast the first 5000 devices');
  });

  it('keeps the guards when a later page times out at the transport level', async () => {
    const redis = fakeRedis();
    const fetchImpl = scriptedFetch([
      { json: { matched: 5000, sent: 5000, nextCursor: 'c1' } },
      { throws: new Error('AbortError') },
    ]);
    const { dispatcher } = makeDispatcher({}, { redis, fetchImpl });
    const r = await dispatcher.observe(CRITICAL);
    assert.equal(r.action, 'error');
    assert.equal(redis.deleted.length, 0);
  });
});

// ── Failure unwind ────────────────────────────────────────────────────────────

describe('failure handling', () => {
  it('releases every guard when the request never reached Vercel', async () => {
    const redis = fakeRedis();
    const { dispatcher } = makeDispatcher(
      { BROADCAST_PUSH_MIN_GAP_S: '900' },
      { redis, fetchImpl: fakeFetch({ throws: new Error('ECONNREFUSED') }) },
    );
    const r = await dispatcher.observe(ROUTINE);
    assert.equal(r.action, 'error');
    // a corroborated high addresses two cohorts, so: dedup + gap + 2 hourly + 2 daily.
    assert.equal(redis.deleted.length, 6, 'every per-cohort slot must be released too');
    assert.ok(redis.deleted.some((k) => k.includes(':seen:')));
    assert.ok(redis.deleted.some((k) => k.endsWith(':gap')));
    assert.ok(redis.deleted.some((k) => k.includes(':cap:')));
  });

  it('releases on a 401, which proves nothing was sent', async () => {
    const redis = fakeRedis();
    const { dispatcher } = makeDispatcher({}, { redis, fetchImpl: fakeFetch({ status: 401, json: {} }) });
    assert.equal((await dispatcher.observe(CRITICAL)).action, 'error');
    assert.ok(redis.deleted.length > 0);
  });

  it('KEEPS the dedup key on a 500 — the handler may already be mid-fan-out', async () => {
    const redis = fakeRedis();
    const { dispatcher } = makeDispatcher({}, { redis, fetchImpl: fakeFetch({ status: 500, json: {} }) });
    assert.equal((await dispatcher.observe(CRITICAL)).action, 'error');
    assert.equal(redis.deleted.length, 0, 'a retry after a partial send would double-blast the install base');
  });

  it('never rejects, whatever the caller passes', async () => {
    const { dispatcher } = makeDispatcher();
    for (const input of [null, undefined, {}, { title: 1, level: {} }]) {
      const r = await dispatcher.observe(input);
      assert.ok(typeof r.action === 'string');
    }
  });
});

// ── Localization ──────────────────────────────────────────────────────────────

describe('i18n', () => {
  it('sends a plain English string when i18n is off', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({}, { translate: async () => ({ tr: 'X' }) });
    await dispatcher.observe(CRITICAL);
    assert.equal(typeof fetchImpl.calls[0].body.alert.body, 'string');
  });

  it('sends a per-language map with an en fallback when i18n is on', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher(
      { BROADCAST_PUSH_I18N: '1', BROADCAST_PUSH_LANGS: 'tr,de' },
      { translate: async () => ({ tr: 'Boğaz yakınında saldırı', de: 'Angriff nahe der Meerenge' }) },
    );
    await dispatcher.observe(CRITICAL);
    const alertBody = fetchImpl.calls[0].body.alert.body;
    assert.equal(alertBody.en, CRITICAL.title, 'pick() in send.ts falls back to .en');
    assert.equal(alertBody.tr, 'Boğaz yakınında saldırı');
    assert.equal(alertBody.de, 'Angriff nahe der Meerenge');
  });

  it('falls back to English rather than dropping the push when the translator throws', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher(
      { BROADCAST_PUSH_I18N: '1', BROADCAST_PUSH_LANGS: 'tr' },
      { translate: async () => { throw new Error('llm down'); } },
    );
    const r = await dispatcher.observe(CRITICAL);
    assert.equal(r.action, 'sent');
    assert.equal(fetchImpl.calls[0].body.alert.body, CRITICAL.title);
  });
});

// ── Wiring into the relay ─────────────────────────────────────────────────────

describe('ais-relay.cjs wiring', () => {
  it('requires the dispatcher', () => {
    assert.match(aisRelaySrc, /require\('\.\/lib\/broadcast-push\.cjs'\)/);
  });

  it('gates construction on BROADCAST_PUSH_ENABLED and Upstash', () => {
    assert.match(aisRelaySrc, /UPSTASH_ENABLED && process\.env\.BROADCAST_PUSH_ENABLED === '1'/);
  });

  it('observes from both the cached and the freshly-classified paths', () => {
    const hooks = aisRelaySrc.match(/broadcastPushObserve\(/g) ?? [];
    // 1 declaration + 2 call sites.
    assert.ok(hooks.length >= 3, `expected the hook at both classify paths, found ${hooks.length}`);
  });

  it('applies the same source-tier gate as the Live Activity hook', () => {
    const fn = aisRelaySrc.slice(aisRelaySrc.indexOf('function broadcastPushObserve'));
    assert.match(fn.slice(0, 900), /shouldDropRelaySourceForTier\(RELAY_GATES_READY/);
  });

  it('applies its own recency gate, wider than the 15min relay one', () => {
    const fn = aisRelaySrc.slice(aisRelaySrc.indexOf('function broadcastPushObserve'));
    assert.match(fn.slice(0, 1400), /BROADCAST_PUSH_RECENCY_MS/);
    assert.match(
      aisRelaySrc,
      /BROADCAST_PUSH_RECENCY_MS \|\| 60 \* 60 \* 1000/,
      'a 15min publish-age wall dropped most stories: the classify sweep itself is ~15min behind publish',
    );
  });

  it('logs every drop — a silent no-op reads exactly like "no news today"', () => {
    const fn = aisRelaySrc.slice(aisRelaySrc.indexOf('function broadcastPushObserve'));
    assert.match(fn.slice(0, 2200), /skip stale/);
    const flush = aisRelaySrc.slice(aisRelaySrc.indexOf('async function flushBroadcastCandidates'));
    assert.match(flush.slice(0, 2200), /action === 'suppressed'/);
  });

  it('buffers instead of racing: the hook only collects, the flush decides', () => {
    const fn = aisRelaySrc.slice(aisRelaySrc.indexOf('function broadcastPushObserve'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    assert.match(body, /broadcastCandidates\.push\(/);
    assert.doesNotMatch(body, /broadcastPushDispatcher\.observe\(/, 'arrival order must not pick the winner');
  });

  it('flushes after every variant pass, critical first, then newest first, one at a time', () => {
    assert.match(aisRelaySrc, /await seedClassifyForVariant\(CLASSIFY_VARIANTS\[v\], seenTitles\);\s*\n\s*await flushBroadcastCandidates\(\);/);
    const flush = aisRelaySrc.slice(aisRelaySrc.indexOf('async function flushBroadcastCandidates'));
    assert.match(flush.slice(0, 2200), /BROADCAST_LEVEL_RANK\[b\.level\].*-.*BROADCAST_LEVEL_RANK\[a\.level\]/);
    assert.match(flush.slice(0, 2200), /\(b\.publishedAt \?\? 0\) - \(a\.publishedAt \?\? 0\)/);
    assert.match(flush.slice(0, 2200), /await broadcastPushDispatcher\.observe\(c\)/);
  });

  it('waits (bounded) for Live Activity verdicts so criticals are ranked too', () => {
    assert.match(aisRelaySrc, /broadcastPendingVerdicts\.push\(broadcastPushDispatcher\.cardRetold\(/);
    assert.match(aisRelaySrc, /const verdict = cardOrBanner\(title, meta, level, variant\);\s+if \(verdict\) broadcastPendingVerdicts\.push\(verdict\)/);
    const flush = aisRelaySrc.slice(aisRelaySrc.indexOf('async function flushBroadcastCandidates'));
    assert.match(flush.slice(0, 1400), /Promise\.race\(\[/);
  });

  it('wires a fail-closed JSON store for near-duplicate memory', () => {
    assert.match(aisRelaySrc, /getJson: \(key\) =>/);
    assert.match(aisRelaySrc, /failed \? \{ ok: false \}/);
    assert.match(aisRelaySrc, /setJson: \(key, value, ttl\) => upstashSet\(key, value, ttl\)/);
  });
});

// ── Contract with the sibling Next.js endpoint ────────────────────────────────

describe('pages/api/push/send.ts contract', { skip: sendEndpointSrc ? false : 'sibling repo not present' }, () => {
  it('honours includeUnsetPriority so default-priority devices are reachable', () => {
    assert.match(sendEndpointSrc, /includeUnsetPriority/);
    assert.match(sendEndpointSrc, /\$in:\s*\[\.\.\.audience\.priority,\s*null\]/);
  });

  it('has no committed admin-secret fallback', () => {
    assert.doesNotMatch(
      sendEndpointSrc,
      /PUSH_ADMIN_SECRET\s*\|\|\s*["'][0-9a-f]{16,}/,
      'a default admin secret makes the endpoint world-writable to anyone with repo access',
    );
  });

  it('compares the bearer in constant time', () => {
    assert.match(sendEndpointSrc, /timingSafeEqual/);
  });

  it('derives the reported env from the host it actually addressed', () => {
    assert.match(sendEndpointSrc, /env:\s*isSandbox\s*\?\s*"sandbox"\s*:\s*"production"/);
  });

  it('pages with a stable _id cursor rather than a skip/offset window', () => {
    assert.match(sendEndpointSrc, /filter\._id\s*=\s*\{\s*\$gt:\s*new ObjectId\(audience\.after\)\s*\}/);
    assert.match(sendEndpointSrc, /\.sort\(\{\s*_id:\s*1\s*\}\)/, 'a cursor is meaningless without a matching sort');
    assert.doesNotMatch(sendEndpointSrc, /\.skip\(/, 'skip/offset double-sends when a device registers mid-run');
  });

  it('rejects a malformed cursor instead of throwing a 500', () => {
    assert.match(sendEndpointSrc, /ObjectId\.isValid\(audience\.after\)/);
  });

  it('reserves budget for the slowest in-flight stream and the cleanup', () => {
    assert.match(sendEndpointSrc, /MAX_DURATION_MS\s*-\s*REQUEST_TIMEOUT_MS\s*-\s*[\d_]+/);
    assert.match(sendEndpointSrc, /maxDuration:\s*300/, 'Vercel Pro ceiling');
  });

  it('resumes from the last ATTEMPTED device, not the last fetched one', () => {
    assert.match(sendEndpointSrc, /const attempted = messages\.length - unsent\.length/);
    assert.match(sendEndpointSrc, /attempted > 0 \? cursorAt\(attempted - 1\)/);
    assert.match(
      sendEndpointSrc,
      /attempted > 0 \? cursorAt\(attempted - 1\) : \(audience\.after \?\? null\)/,
      'zero progress must hand back the incoming cursor, not null',
    );
  });
});

describe('lib/apns.ts hardening', { skip: apnsLibSrc ? false : 'sibling repo not present' }, () => {
  it('bounds every stream, so one hung request cannot retire a worker', () => {
    assert.match(apnsLibSrc, /REQUEST_TIMEOUT_MS/);
    assert.match(apnsLibSrc, /reason:\s*"RequestTimeout"/);
    assert.match(apnsLibSrc, /NGHTTP2_CANCEL/, 'the stream must be cancelled, not just abandoned');
  });

  it('settles each stream exactly once', () => {
    assert.match(apnsLibSrc, /if \(done\) return;/, 'end + error + timeout can all fire on one stream');
  });

  it('bounds the connect handshake', () => {
    assert.match(apnsLibSrc, /CONNECT_TIMEOUT_MS/);
    assert.match(apnsLibSrc, /client\.once\("connect"/);
  });

  it('stops dequeuing at the deadline and returns the untouched tail', () => {
    assert.match(apnsLibSrc, /if \(deadline !== undefined && Date\.now\(\) >= deadline\) return;/);
    assert.match(apnsLibSrc, /return \{ results, unsent: queue \}/);
  });

  it('closes the session even when a worker throws', () => {
    assert.match(apnsLibSrc, /\} finally \{[\s\S]*client\.close\(\)/);
  });
});

describe('variant scoping', () => {
  const relaySrc = readFileSync(resolve(__dirname, '..', 'scripts', 'ais-relay.cjs'), 'utf-8');

  it('only the world variant may broadcast', () => {
    assert.match(
      relaySrc,
      /BROADCAST_PUSH_VARIANTS = new Set\(\s*\n?\s*\(process\.env\.BROADCAST_PUSH_VARIANTS \|\| 'full'\)/,
      'the relay classifies each variant against its OWN feeds, so "high" for tech is noise for everyone else',
    );
    assert.match(relaySrc, /if \(!BROADCAST_PUSH_VARIANTS\.has\(variant\)\) return;/);
  });

  it('threads the variant through from both classify call sites', () => {
    // Nested parens in the arguments defeat a regex, so match the exact lines.
    assert.match(
      relaySrc,
      /observeCriticalSurfaces\(titleArr\[i\], allTitles\.get\(titleArr\[i\]\), level, variant\);/,
      'cached-classification path must route through the coordinator',
    );
    assert.match(
      relaySrc,
      /observeCriticalSurfaces\(chunk\[idx\], meta, level, variant\);/,
      'freshly-classified path must route through the coordinator',
    );
    // 1 declaration + 4 coordinator-internal calls; classify paths call the
    // coordinator, never broadcastPushObserve directly.
    const direct = (relaySrc.match(/broadcastPushObserve\(titleArr|broadcastPushObserve\(chunk/g) ?? []).length;
    assert.equal(direct, 0, 'classify paths must not bypass observeCriticalSurfaces');
  });
});

describe('one loud surface per critical', () => {
  it('cedes the banner when the activity owns the story, fires it when held', () => {
    // The card machinery's half moved to cardOrBanner when the retelling check went in front of it (2026-12-28).
    const fn = aisRelaySrc.slice(aisRelaySrc.indexOf('function cardOrBanner'));
    assert.match(fn.slice(0, 2600), /action === 'started'/);
    assert.match(fn.slice(0, 2600), /action === 'updated'/);
    assert.match(aisRelaySrc, /LA_CEDE_NOOP_REASONS = new Set\(\['already-started', 'no-new-reports'\]\)/);
    assert.match(fn.slice(0, 2600), /ceded to live activity/);
    assert.match(fn.slice(0, 2600), /\.catch\(\(\) => broadcastPushObserve/, 'an LA failure must not swallow the banner');
    assert.match(fn.slice(0, 2600), /no card for critical/, 'a decline must say why, or it reads as a dead card pipeline');
    const gate = aisRelaySrc.slice(aisRelaySrc.indexOf('function observeCriticalSurfaces'), aisRelaySrc.indexOf('function cardOrBanner'));
    assert.match(gate, /\}, \(\) => cardOrBanner\(title, meta, level, variant\)\)\);/, 'a failed check must not swallow the card or the banner');
    assert.match(gate, /if \(check\?\.skip\) \{[\s\S]{0,260}broadcastPushObserve\(title, meta, level, variant\);/, 'a retelling still goes to the banner path');
  });

  it('high stories keep their banner without touching the activity path', () => {
    const fn = aisRelaySrc.slice(aisRelaySrc.indexOf('function observeCriticalSurfaces'));
    assert.match(fn.slice(0, 500), /if \(level !== 'critical'\) \{\s*\n\s*broadcastPushObserve/);
  });
});

describe('localized banner titles', () => {
  const { TITLE_MAP_BY_LEVEL } = require('../scripts/lib/broadcast-push.cjs');

  it('sends a per-language title map, resolved server-side (no APNs loc-key)', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher();
    await dispatcher.observe(CRITICAL);
    const { title } = fetchImpl.calls[0].body.alert;
    assert.equal(typeof title, 'object');
    assert.equal(title.tr, 'KÜRESEL UYARI');
    assert.equal(title.en, 'WORLD ALERT');
  });

  it('high uses the catalog Breaking News strings', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher();
    await dispatcher.observe({ ...CRITICAL, level: 'high', sources: 2 });
    assert.equal(fetchImpl.calls[0].body.alert.title.tr, 'Son Dakika');
  });

  it('every level map ships en and only base language codes', () => {
    for (const [level, map] of Object.entries(TITLE_MAP_BY_LEVEL)) {
      assert.ok(map.en, `${level} missing en fallback`);
      for (const lang of Object.keys(map)) {
        assert.doesNotMatch(lang, /[-_]/, `${level}.${lang}: devices send languageCode only`);
      }
    }
  });

  it('titles match the app catalog verbatim', () => {
    const { readFileSync } = require('node:fs');
    let cat;
    try {
      cat = JSON.parse(readFileSync(resolve(__dirname, '..', '..', 'WorldView', 'WorldMonitor', 'Localizable.xcstrings'), 'utf-8'));
    } catch { return; }
    const tr = cat.strings['Breaking News']?.localizations?.tr?.stringUnit?.value;
    if (tr) assert.equal(TITLE_MAP_BY_LEVEL.high.tr, tr, 'drifted from the String Catalog');
  });
});

describe('corroboration maps onto user tolerance', () => {
  it('an uncorroborated high reaches ONLY the low cohort — they asked for the firehose', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher();
    const r = await dispatcher.observe({ ...CRITICAL, level: 'high', sources: 1 });
    assert.equal(r.action, 'sent');
    assert.deepEqual(r.audience, ['low']);
    const { audience } = fetchImpl.calls[0].body;
    assert.deepEqual(audience.priority, ['low']);
    assert.equal(audience.includeUnsetPriority, false, 'unset means the medium default, which did not ask for unconfirmed news');
  });

  it('a corroborated high reaches medium + low', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher();
    assert.equal((await dispatcher.observe({ ...CRITICAL, level: 'high', sources: 2 })).action, 'sent');
    assert.deepEqual(fetchImpl.calls[0].body.audience.priority, ['medium', 'low']);
  });

  it('critical is exempt — single-source critical still reaches everyone', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher();
    assert.equal((await dispatcher.observe({ ...CRITICAL, sources: 1 })).action, 'sent');
    assert.deepEqual(fetchImpl.calls[0].body.audience.priority, ['high', 'medium', 'low']);
  });

  it('missing sources counts as 1, not as a free pass to medium', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher();
    await dispatcher.observe({ ...CRITICAL, level: 'high' });
    assert.deepEqual(fetchImpl.calls[0].body.audience.priority, ['low']);
  });
});

describe('daily cap', () => {
  it('stops at the configured broadcasts per UTC day, across hours', async () => {
    let clock = 1_800_000_000_000;
    const redis = fakeRedis();
    const { dispatcher, fetchImpl } = makeDispatcher(
      { BROADCAST_PUSH_MIN_GAP_S: '0', BROADCAST_PUSH_HOURLY_CAP: '10', BROADCAST_PUSH_DAILY_CAP: '2' },
      { redis, now: () => clock },
    );
    assert.equal((await dispatcher.observe({ ...CRITICAL, title: 'S1' })).action, 'sent');
    clock += 3_600_000; // hourly cap resets, daily must not
    assert.equal((await dispatcher.observe({ ...CRITICAL, title: 'S2' })).action, 'sent');
    clock += 3_600_000;
    const third = await dispatcher.observe({ ...CRITICAL, title: 'S3' });
    assert.equal(third.action, 'suppressed');
    assert.match(third.reason, /daily cap/);
    assert.equal(fetchImpl.calls.length, 2);
  });

  it('refills on the next UTC day', async () => {
    let clock = 1_800_000_000_000;
    const redis = fakeRedis();
    const { dispatcher } = makeDispatcher(
      { BROADCAST_PUSH_MIN_GAP_S: '0', BROADCAST_PUSH_HOURLY_CAP: '10', BROADCAST_PUSH_DAILY_CAP: '1' },
      { redis, now: () => clock },
    );
    assert.equal((await dispatcher.observe({ ...CRITICAL, title: 'D1' })).action, 'sent');
    clock += 86_400_000;
    assert.equal((await dispatcher.observe({ ...CRITICAL, title: 'D2' })).action, 'sent');
  });

  it('releases the daily slot too when the transport fails before any page lands', async () => {
    const redis = fakeRedis();
    const { dispatcher } = makeDispatcher(
      { BROADCAST_PUSH_MIN_GAP_S: '900' },
      { redis, fetchImpl: scriptedFetch([{ throws: new Error('ECONNREFUSED') }]) },
    );
    await dispatcher.observe(CRITICAL);
    assert.ok(redis.deleted.some((k) => k.includes(':daycap:')), 'a failed send must not burn a daily slot');
  });
});

describe('i18n resilience', () => {
  it('retries once when every provider declined, then uses the second answer', async () => {
    let calls = 0;
    const translate = async () => (++calls === 1 ? {} : { tr: 'Çeviri geldi' });
    const { dispatcher, fetchImpl } = makeDispatcher(
      { BROADCAST_PUSH_I18N: '1', BROADCAST_PUSH_LANGS: 'tr' }, { translate });
    await dispatcher.observe(CRITICAL);
    assert.equal(calls, 2);
    assert.equal(fetchImpl.calls[0].body.alert.body.tr, 'Çeviri geldi');
  });

  it('falls back to source text with a WARNING when the retry also comes back empty', async () => {
    const warns = [];
    const redis = fakeRedis();
    const dispatcher = createBroadcastPushDispatcher({
      env: { ...BASE_ENV, BROADCAST_PUSH_I18N: '1', BROADCAST_PUSH_LANGS: 'tr' },
      redis, fetchImpl: fakeFetch(),
      log: { log: () => {}, warn: (m) => warns.push(m) },
      now: () => 1_800_000_000_000,
      translate: async () => ({}),
    });
    const r = await dispatcher.observe(CRITICAL);
    assert.equal(r.action, 'sent', 'delivery still beats dropping');
    assert.ok(warns.some((w) => w.includes('i18n returned no languages')), 'the miss must not be silent');
  });
});

describe('rate limits defer a story, never consume it', () => {
  it('releases the dedup key when the min-gap blocks, so the next sweep retries', async () => {
    const redis = fakeRedis();
    const { dispatcher, fetchImpl } = makeDispatcher({ BROADCAST_PUSH_MIN_GAP_S: '900' }, { redis });
    await dispatcher.observe({ ...ROUTINE, title: 'Winner' });
    const loser = await dispatcher.observe({ ...ROUTINE, title: 'Bigger story that lost the race' });
    assert.equal(loser.action, 'suppressed');
    assert.match(loser.reason, /min-gap/);
    // Gap expires; the same story must be eligible again rather than "already broadcast".
    redis.store.delete('wm:broadcast-push:v1:gap');
    const retry = await dispatcher.observe({ ...ROUTINE, title: 'Bigger story that lost the race' });
    assert.equal(retry.action, 'sent', 'a story that never went out must not be burned for the dedup TTL');
    assert.equal(fetchImpl.calls.length, 2);
  });

  it('releases the gap too when the caps reject — an unsent story must not silence 15min', async () => {
    const redis = fakeRedis();
    const { dispatcher } = makeDispatcher(
      { BROADCAST_PUSH_MIN_GAP_S: '900', BROADCAST_PUSH_HOURLY_CAP: '1', BROADCAST_PUSH_DAILY_CAP: '1' },
      { redis },
    );
    await dispatcher.observe({ ...CRITICAL, title: 'First' });           // consumes both caps
    redis.store.delete('wm:broadcast-push:v1:gap');
    const blocked = await dispatcher.observe({ ...CRITICAL, title: 'Second' });
    assert.equal(blocked.action, 'suppressed');
    assert.equal(redis.store.has('wm:broadcast-push:v1:gap'), false, 'a cap rejection must not leave the gap held');
  });

  it('a story that WAS sent keeps its dedup key', async () => {
    const { dispatcher } = makeDispatcher();
    assert.equal((await dispatcher.observe(CRITICAL)).action, 'sent');
    assert.equal((await dispatcher.observe(CRITICAL)).action, 'suppressed');
  });
});

describe('per-cohort budgets', () => {
  it('a low-only story cannot starve the cohorts it never addressed', async () => {
    const redis = fakeRedis();
    const env = { BROADCAST_PUSH_MIN_GAP_S: '0', BROADCAST_PUSH_HOURLY_CAP: '10', BROADCAST_PUSH_DAILY_CAP: '2' };
    const { dispatcher, fetchImpl } = makeDispatcher(env, { redis });
    // Two uncorroborated highs exhaust `low`'s daily budget.
    await dispatcher.observe({ ...CRITICAL, level: 'high', title: 'Overnight one', sources: 1 });
    await dispatcher.observe({ ...CRITICAL, level: 'high', title: 'Overnight two', sources: 1 });
    const third = await dispatcher.observe({ ...CRITICAL, level: 'high', title: 'Overnight three', sources: 1 });
    assert.equal(third.action, 'suppressed');
    assert.match(third.reason, /daily cap reached \(low\)/);
    // The overnight run spent `low`'s budget and nobody else's.
    const overnight = [...redis.store.keys()].filter((k) => k.includes(':daycap:'));
    assert.equal(overnight.filter((k) => k.includes(':low:')).length, 2);
    assert.equal(overnight.filter((k) => k.includes(':high:')).length, 0, 'high must not have been billed for low-only sends');
    assert.equal(overnight.filter((k) => k.includes(':medium:')).length, 0);
    // So a critical still reaches high + medium, whose budgets are untouched.
    const crit = await dispatcher.observe({ ...CRITICAL, title: 'Real crisis breaks' });
    assert.equal(crit.action, 'sent', 'a full `low` must not veto the cohorts that still have room');
    assert.deepEqual(crit.audience, ['high', 'medium']);
    assert.deepEqual(fetchImpl.calls.at(-1).body.audience.priority, ['high', 'medium']);
  });

  it('a critical claims a slot in every cohort it addresses', async () => {
    const redis = fakeRedis();
    const { dispatcher } = makeDispatcher({ BROADCAST_PUSH_MIN_GAP_S: '0' }, { redis });
    await dispatcher.observe(CRITICAL);
    const day = [...redis.store.keys()].filter((k) => k.includes(':daycap:'));
    assert.equal(day.length, 3);
    for (const c of ['high', 'medium', 'low']) {
      assert.ok(day.some((k) => k.includes(`:${c}:`)), `${c} budget not charged`);
    }
  });

  it('drops the full cohort and sends to the rest, instead of vetoing the story', async () => {
    const redis = fakeRedis();
    const env = { BROADCAST_PUSH_MIN_GAP_S: '0', BROADCAST_PUSH_HOURLY_CAP: '10', BROADCAST_PUSH_DAILY_CAP: '1' };
    const { dispatcher, fetchImpl } = makeDispatcher(env, { redis });
    await dispatcher.observe({ ...CRITICAL, level: 'high', title: 'Fills low only', sources: 1 });
    const sent = await dispatcher.observe({ ...CRITICAL, title: 'Critical past a full low' });
    assert.equal(sent.action, 'sent');
    assert.deepEqual(sent.audience, ['high', 'medium'], '`low` is full, the other two are not');
    assert.deepEqual(fetchImpl.calls.at(-1).body.audience.priority, ['high', 'medium']);
    // `low` was charged exactly once, by the story it actually received.
    const lowDays = [...redis.store.keys()].filter((k) => k.includes(':daycap:low:'));
    assert.equal(lowDays.length, 1);
  });

  it('hands back an hourly slot a cohort wins but then loses on the daily cap', async () => {
    let clock = 1_800_000_000_000;
    const redis = fakeRedis();
    const env = { BROADCAST_PUSH_MIN_GAP_S: '0', BROADCAST_PUSH_HOURLY_CAP: '10', BROADCAST_PUSH_DAILY_CAP: '1' };
    const { dispatcher } = makeDispatcher(env, { redis, now: () => clock });
    await dispatcher.observe({ ...CRITICAL, level: 'high', title: 'Fills low only', sources: 1 });
    clock += 3_600_000; // fresh hour bucket, same UTC day
    const sent = await dispatcher.observe({ ...CRITICAL, title: 'Critical in the next hour' });
    assert.equal(sent.action, 'sent');
    assert.deepEqual(sent.audience, ['high', 'medium']);
    const hour = Math.floor(clock / 3_600_000);
    assert.equal(
      redis.store.has(`wm:broadcast-push:v1:cap:low:${hour}:0`), false,
      "low cleared the hour but not the day, so its hourly slot must not stay held",
    );
  });

  it('suppresses only when EVERY addressed cohort is full', async () => {
    const redis = fakeRedis();
    const env = { BROADCAST_PUSH_MIN_GAP_S: '0', BROADCAST_PUSH_HOURLY_CAP: '10', BROADCAST_PUSH_DAILY_CAP: '1' };
    const { dispatcher } = makeDispatcher(env, { redis });
    await dispatcher.observe({ ...CRITICAL, title: 'Spends all three' });
    const blocked = await dispatcher.observe({ ...CRITICAL, title: 'Nothing left anywhere' });
    assert.equal(blocked.action, 'suppressed');
    assert.match(blocked.reason, /daily cap reached \(high,medium,low\)/);
  });
});

// ── Critical never waits behind the routine flow ──────────────────────────────

describe('critical priority', () => {
  it('is not held by the min-gap a routine story set', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher({ BROADCAST_PUSH_MIN_GAP_S: '1800' });
    assert.equal((await dispatcher.observe({ ...ROUTINE, title: 'Routine story goes first' })).action, 'sent');
    const crit = await dispatcher.observe({ ...CRITICAL, title: 'Missiles strike capital overnight' });
    assert.equal(crit.action, 'sent');
    assert.equal(fetchImpl.calls.length, 2);
  });

  it('still sets the gap when free, so routine stories keep their distance', async () => {
    const { dispatcher } = makeDispatcher({ BROADCAST_PUSH_MIN_GAP_S: '1800' });
    assert.equal((await dispatcher.observe(CRITICAL)).action, 'sent');
    const routine = await dispatcher.observe({ ...ROUTINE, title: 'Parliament passes budget bill' });
    assert.equal(routine.action, 'suppressed');
    assert.match(routine.reason, /min-gap/);
  });

  it('is exempt from the hourly cap but bounded by the daily cap', async () => {
    const { dispatcher } = makeDispatcher({
      BROADCAST_PUSH_MIN_GAP_S: '0', BROADCAST_PUSH_HOURLY_CAP: '1', BROADCAST_PUSH_DAILY_CAP: '2',
    });
    assert.equal((await dispatcher.observe({ ...CRITICAL, title: 'Alpha event erupts in Kyiv' })).action, 'sent');
    assert.equal((await dispatcher.observe({ ...CRITICAL, title: 'Bravo event erupts in Lagos' })).action, 'sent');
    const third = await dispatcher.observe({ ...CRITICAL, title: 'Charlie event erupts in Lima' });
    assert.equal(third.action, 'suppressed');
    assert.match(third.reason, /daily cap/);
  });
});

// ── Near-duplicate suppression ────────────────────────────────────────────────

describe('near-duplicates never repeat', () => {
  const env = { BROADCAST_PUSH_MIN_GAP_S: '0', BROADCAST_PUSH_HOURLY_CAP: '10', BROADCAST_PUSH_DAILY_CAP: '20' };

  it('suppresses an outlet rewrite of a story already sent to the same cohorts', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher(env);
    await dispatcher.observe({ ...ROUTINE, title: 'Trump bans media outlets CNN, MS NOW, Politico from White House' });
    const rewrite = await dispatcher.observe({ ...ROUTINE, title: "Trump says he's banning CNN, Politico and MS NOW from the White House" });
    assert.equal(rewrite.action, 'suppressed');
    assert.match(rewrite.reason, /near-duplicate/);
    assert.equal(fetchImpl.calls.length, 1);
  });

  it('a critical rewrite is suppressed too — priority does not buy a repeat', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher(env);
    await dispatcher.observe({ ...CRITICAL, title: '2 ships attacked in Strait of Hormuz as tensions rise' });
    const again = await dispatcher.observe({ ...CRITICAL, title: 'Two ships attacked in the Strait of Hormuz, tensions rise' });
    assert.equal(again.action, 'suppressed');
    assert.equal(fetchImpl.calls.length, 1);
  });

  it('a corroborated rewrite of a low-only story reaches only the cohorts that missed it', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher(env);
    const first = await dispatcher.observe({ ...ROUTINE, sources: 1, title: 'Trump signs broad Russia sanctions bill' });
    assert.deepEqual(first.audience, ['low']);
    const corroborated = await dispatcher.observe({ ...ROUTINE, sources: 3, title: 'Trump signs Bill authorising sweeping Russia sanctions' });
    assert.equal(corroborated.action, 'sent');
    assert.deepEqual(corroborated.audience, ['medium'], '`low` already has it');
    assert.deepEqual(fetchImpl.calls.at(-1).body.audience.priority, ['medium']);
  });

  it('keeps distinct events apart even when they share most words', async () => {
    const { dispatcher, fetchImpl } = makeDispatcher(env);
    await dispatcher.observe({ ...ROUTINE, title: 'Earthquake of magnitude 7.1 hits Japan' });
    const other = await dispatcher.observe({ ...ROUTINE, title: 'Earthquake of magnitude 6.2 hits Turkey' });
    assert.equal(other.action, 'sent');
    assert.equal(fetchImpl.calls.length, 2);
  });

  it('forgets after the window', async () => {
    let clock = 1_800_000_000_000;
    const { dispatcher } = makeDispatcher(env, { now: () => clock });
    await dispatcher.observe({ ...ROUTINE, title: 'Trump signs broad Russia sanctions bill' });
    clock += 25 * 3_600_000;
    const later = await dispatcher.observe({ ...ROUTINE, title: 'Trump signs Russia sanctions bill into law' });
    assert.equal(later.action, 'sent');
  });

  it('releases every guard on a near-dup, so a later wider audience can still be reached', async () => {
    const redis = fakeRedis();
    const { dispatcher } = makeDispatcher({ ...env, BROADCAST_PUSH_MIN_GAP_S: '900' }, { redis });
    await dispatcher.observe({ ...ROUTINE, title: 'Trump signs broad Russia sanctions bill' });
    redis.store.delete('wm:broadcast-push:v1:gap');
    await dispatcher.observe({ ...ROUTINE, title: 'Trump signs sweeping Russia sanctions bill' });
    assert.equal(redis.store.has('wm:broadcast-push:v1:gap'), false, 'a suppressed rewrite must not hold the gap');
    const seen = [...redis.store.keys()].filter((k) => k.includes(':seen:'));
    assert.equal(seen.length, 1, 'only the story that went out keeps its dedup key');
  });

  it('fails closed when the store cannot be read', async () => {
    const redis = fakeRedis();
    redis.getJson = async () => ({ ok: false });
    const { dispatcher, fetchImpl } = makeDispatcher(env, { redis });
    const r = await dispatcher.observe(ROUTINE);
    assert.equal(r.action, 'suppressed');
    assert.match(r.reason, /store unavailable/);
    assert.equal(fetchImpl.calls.length, 0);
  });

  it('does not record a story that never landed', async () => {
    const redis = fakeRedis();
    const { dispatcher } = makeDispatcher(env, { redis, fetchImpl: fakeFetch({ throws: new Error('ECONNREFUSED') }) });
    await dispatcher.observe(ROUTINE);
    assert.equal(redis.store.has('wm:broadcast-push:v1:recent'), false);
  });
});

// ── The story judge ───────────────────────────────────────────────────────────

describe('a story already announced: retelling or new development (2026-12-28)', () => {
  const env = { BROADCAST_PUSH_MIN_GAP_S: '0', BROADCAST_PUSH_HOURLY_CAP: '10', BROADCAST_PUSH_DAILY_CAP: '20' };
  const FIRST = 'Trump says US has launched strikes on Cuba’s drone and missile program';
  /** A judge that answers from a table and records what it was asked. */
  function fakeJudge(answers) {
    const calls = [];
    const fn = async (q) => {
      calls.push(q);
      if (!(q.headline in answers)) return { same: [] };
      const a = answers[q.headline];
      return typeof a === 'function' ? a(q) : a;
    };
    fn.calls = calls;
    return fn;
  }

  it('holds back another outlet\'s wording that shares too few words for sameStory', async () => {
    const judge = fakeJudge({ 'US Has Attacked Cuba': { same: [1], why: 'same strikes' } });
    const { dispatcher, fetchImpl } = makeDispatcher(env, { judge });
    await dispatcher.observe({ ...CRITICAL, title: FIRST });
    const again = await dispatcher.observe({ ...CRITICAL, title: 'US Has Attacked Cuba' });
    assert.equal(again.action, 'suppressed');
    assert.match(again.reason, /near-duplicate.*Trump says US has launched.*same strikes/);
    assert.equal(fetchImpl.calls.length, 1);
    assert.deepEqual(judge.calls[0].earlier, [{ headline: FIRST, minutesAgo: 0 }]);
  });

  it('sends a new development of the same story, however many words it shares', async () => {
    // sameStory alone calls this pair one story: the judge is what lets it through.
    const judge = fakeJudge({});
    const { dispatcher, fetchImpl } = makeDispatcher(env, { judge });
    await dispatcher.observe({ ...CRITICAL, title: '2 ships attacked in Strait of Hormuz as tensions rise' });
    const next = await dispatcher.observe({ ...CRITICAL, title: 'Two more ships attacked in the Strait of Hormuz, tensions rise' });
    assert.equal(next.action, 'sent');
    assert.equal(fetchImpl.calls.length, 2);
  });

  it('gives the judge every related telling with its age, and none that is unrelated', async () => {
    let clock = 1_800_000_000_000;
    const judge = fakeJudge({});
    const { dispatcher } = makeDispatcher(env, { judge, now: () => clock });
    await dispatcher.observe({ ...CRITICAL, title: FIRST });
    clock += 40 * 60_000;
    await dispatcher.observe({ ...CRITICAL, title: 'Death toll in Congo’s Ebola outbreak surpasses 7,000 people' });
    assert.equal(judge.calls.length, 0, 'nothing related: nobody is asked');
    clock += 50 * 60_000;
    await dispatcher.observe({ ...CRITICAL, title: 'U.S. closes Cuba airspace to commercial flights after attack' });
    assert.equal(judge.calls.length, 1);
    assert.deepEqual(judge.calls[0].earlier, [{ headline: FIRST, minutesAgo: 90 }]);
  });

  it('a retelling still reaches the cohorts the story has not reached', async () => {
    const judge = fakeJudge({ 'US Has Attacked Cuba': { same: [1] } });
    const { dispatcher } = makeDispatcher(env, { judge });
    const first = await dispatcher.observe({ ...ROUTINE, sources: 3, title: FIRST });
    assert.deepEqual(first.audience, ['medium', 'low']);
    const critical = await dispatcher.observe({ ...CRITICAL, title: 'US Has Attacked Cuba' });
    assert.equal(critical.action, 'sent');
    assert.deepEqual(critical.audience, ['high']);
  });

  for (const [name, answer] of [
    ['no answer', null],
    ['an answer that is not a list', { same: 'yes' }],
    ['a number that names no telling', { same: [3] }],
    ['a judge that throws', () => { throw new Error('boom'); }],
  ]) {
    it(`falls back to shared words on ${name}`, async () => {
      const judge = fakeJudge({
        'Two ships attacked in the Strait of Hormuz, tensions rise': answer,
        'Iran seizes a third tanker in Strait of Hormuz': answer,
      });
      const { dispatcher, fetchImpl } = makeDispatcher(env, { judge });
      await dispatcher.observe({ ...CRITICAL, title: '2 ships attacked in Strait of Hormuz as tensions rise' });
      const rewrite = await dispatcher.observe({ ...CRITICAL, title: 'Two ships attacked in the Strait of Hormuz, tensions rise' });
      assert.equal(rewrite.action, 'suppressed', 'sameStory still catches the rewrite');
      const other = await dispatcher.observe({ ...CRITICAL, title: 'Iran seizes a third tanker in Strait of Hormuz' });
      assert.equal(other.action, 'sent', 'and a failing judge never holds back what words keep apart');
      assert.equal(fetchImpl.calls.length, 2);
    });
  }

  it('stops asking for five minutes after a judge that gave no verdict', async () => {
    let clock = 1_800_000_000_000;
    const judge = fakeJudge({ 'US Has Attacked Cuba': null });
    const { dispatcher } = makeDispatcher(env, { judge, now: () => clock });
    await dispatcher.observe({ ...CRITICAL, title: FIRST });
    await dispatcher.observe({ ...CRITICAL, title: 'US Has Attacked Cuba' });
    await dispatcher.observe({ ...CRITICAL, title: 'BREAKING: US attacks Cuba' });
    assert.equal(judge.calls.length, 1, 'the second related headline is not held up by a judge that is down');
    clock += 5 * 60_000 + 1;
    await dispatcher.observe({ ...CRITICAL, title: 'U.S. Executes Unprecedented Strikes On Cuba (Updated)' });
    assert.equal(judge.calls.length, 2);
  });

  it('does not ask again while the tellings it judged stay the same', async () => {
    const judge = fakeJudge({ 'US Has Attacked Cuba': { same: [1] } });
    const { dispatcher } = makeDispatcher(env, { judge });
    await dispatcher.observe({ ...CRITICAL, title: FIRST });
    await dispatcher.observe({ ...CRITICAL, title: 'US Has Attacked Cuba' });
    const later = await dispatcher.observe({ ...CRITICAL, title: 'US Has Attacked Cuba' });
    assert.equal(later.action, 'suppressed');
    assert.equal(judge.calls.length, 1);
    // A further alert in the story: the held headline is judged against it too.
    await dispatcher.observe({ ...CRITICAL, title: 'U.S. closes Cuba airspace to commercial flights after attack' });
    await dispatcher.observe({ ...CRITICAL, title: 'US Has Attacked Cuba' });
    assert.equal(judge.calls.at(-1).earlier.length, 2);
  });

  it('BROADCAST_PUSH_STORY_JUDGE=0 never asks', async () => {
    const judge = fakeJudge({});
    const { dispatcher } = makeDispatcher({ ...env, BROADCAST_PUSH_STORY_JUDGE: '0' }, { judge });
    await dispatcher.observe({ ...CRITICAL, title: FIRST });
    const again = await dispatcher.observe({ ...CRITICAL, title: 'US Has Attacked Cuba' });
    assert.equal(again.action, 'sent', 'words alone: the 2026-12-28 behaviour');
    assert.equal(judge.calls.length, 0);
    assert.equal(dispatcher.config.storyJudge, false);
  });

  it('keeps the judge\'s verdicts for a look after the fact', async () => {
    const judge = fakeJudge({ 'US Has Attacked Cuba': { same: [1], why: 'same strikes' } });
    const { dispatcher, redis } = makeDispatcher(env, { judge });
    await dispatcher.observe({ ...CRITICAL, title: FIRST });
    await dispatcher.observe({ ...CRITICAL, title: 'US Has Attacked Cuba' });
    const rows = redis.store.get('wm:broadcast-push:v1:judge-log').value;
    assert.equal(rows.length, 1);
    assert.deepEqual({ h: rows[0].h, same: rows[0].same, why: rows[0].why }, { h: 'US Has Attacked Cuba', same: [FIRST], why: 'same strikes' });
  });

  describe('Live Activity cards', () => {
    const retells = { same: [1] };

    it('no second card for a retelling of a story that has one, but its banner goes to everyone once', async () => {
      const judge = fakeJudge({ 'US Has Attacked Cuba': retells, 'BREAKING: US attacks Cuba': (q) => ({ same: q.earlier.map((_, i) => i + 1) }) });
      const { dispatcher, fetchImpl } = makeDispatcher(env, { judge });
      assert.deepEqual(await dispatcher.cardRetold({ title: FIRST }), { skip: false });
      await dispatcher.noteCardStart({ title: FIRST });

      const check = await dispatcher.cardRetold({ title: 'US Has Attacked Cuba' });
      assert.equal(check.skip, true);
      assert.match(check.reason, /retells "Trump says US has launched/);
      // The card reached only devices that show cards: the banner still owes everyone the story.
      const banner = await dispatcher.observe({ ...CRITICAL, title: 'US Has Attacked Cuba' });
      assert.equal(banner.action, 'sent');
      assert.deepEqual(banner.audience, ['high', 'medium', 'low']);
      // From here on a telling is a repeat on both surfaces.
      assert.equal((await dispatcher.cardRetold({ title: 'BREAKING: US attacks Cuba' })).skip, true);
      assert.equal((await dispatcher.observe({ ...CRITICAL, title: 'BREAKING: US attacks Cuba' })).action, 'suppressed');
      assert.equal(fetchImpl.calls.length, 1);
    });

    it('lets the card\'s own headline through, so the machinery can update it', async () => {
      const judge = fakeJudge({ [FIRST]: retells });
      const { dispatcher } = makeDispatcher(env, { judge });
      await dispatcher.noteCardStart({ title: FIRST });
      assert.deepEqual(await dispatcher.cardRetold({ title: FIRST }), { skip: false });
      assert.equal(judge.calls.length, 0);
    });

    it('no card for a retelling of a banner that reached every cohort', async () => {
      const judge = fakeJudge({ 'US Has Attacked Cuba': retells });
      const { dispatcher } = makeDispatcher(env, { judge });
      await dispatcher.observe({ ...CRITICAL, title: FIRST });
      assert.equal((await dispatcher.cardRetold({ title: 'US Has Attacked Cuba' })).skip, true);
    });

    it('a story that only reached part of the audience may still get its card', async () => {
      const judge = fakeJudge({ 'US Has Attacked Cuba': retells });
      const { dispatcher } = makeDispatcher(env, { judge });
      await dispatcher.observe({ ...ROUTINE, sources: 3, title: FIRST });
      assert.deepEqual(await dispatcher.cardRetold({ title: 'US Has Attacked Cuba' }), { skip: false });
    });

    it('a new development gets its card', async () => {
      const judge = fakeJudge({});
      const { dispatcher } = makeDispatcher(env, { judge });
      await dispatcher.noteCardStart({ title: FIRST });
      assert.deepEqual(await dispatcher.cardRetold({ title: 'U.S. closes Cuba airspace to commercial flights after attack' }), { skip: false });
    });

    it('fails open when the store cannot be read: the card machinery decides, as before', async () => {
      const redis = fakeRedis();
      redis.getJson = async () => ({ ok: false });
      const { dispatcher } = makeDispatcher(env, { redis, judge: fakeJudge({}) });
      assert.deepEqual(await dispatcher.cardRetold({ title: FIRST }), { skip: false });
    });
  });

  it('is wired to the relay\'s classify chain and to the card path', () => {
    assert.match(aisRelaySrc, /judge: broadcastStoryJudge,/);
    assert.match(aisRelaySrc, /for \(const provider of CLASSIFY_LLM_PROVIDERS\) \{[\s\S]{0,1400}BROADCAST_JUDGE_SYSTEM_PROMPT/);
    assert.match(aisRelaySrc, /await broadcastPushDispatcher\.noteCardStart\(\{ title \}\);/);
  });
});

describe('relatedStory — who the judge is asked about', () => {
  const { headlineFingerprint: fp, relatedStory } = require('../scripts/lib/broadcast-push.cjs');
  const FIRST = 'Trump says US has launched strikes on Cuba’s drone and missile program';
  // The WORLD ALERTs that followed it on 2026-12-28; sameStory let every one through.
  for (const title of [
    'BREAKING: US attacks Cuba',
    'U.S. Executes Unprecedented Strikes On Cuba (Updated)',
    'World reacts to US military strikes on Cuba announced by Trump - Reuters',
    'Stocks falter on chip worries; US attack on Cuba lifts dollar - Reuters',
    'US Has Attacked Cuba',
    'Cuban state media confirms US strikes on Havana port - Reuters',
    'US launches airstrikes on Cuba, a major escalation after threatening the island for months',
    'U.S. closes Cuba airspace to commercial flights after attack',
  ]) it(`related: ${title.slice(0, 50)}`, () => assert.ok(relatedStory(fp(title), fp(FIRST)) && relatedStory(fp(FIRST), fp(title))));
  for (const [a, b] of [
    [FIRST, 'Death toll in Congo’s Ebola outbreak surpasses 7,000 people'],
    ['Finland Confirms Downed Object Was Russian Cruise Missile - Reuters', 'Bangladesh bars former Prime Minister Sheikh Hasina’s return - Reuters'],
  ]) it(`unrelated: ${a.slice(0, 40)} / ${b.slice(0, 30)}`, () => assert.ok(!relatedStory(fp(a), fp(b)) && !relatedStory(fp(b), fp(a))));
});

describe('sameStory — calibrated on the 2026-09-19 production log', () => {
  const { headlineFingerprint: fp, sameStory } = require('../scripts/lib/broadcast-push.cjs');
  const same = [
    ['Trump bans media outlets CNN, MS NOW, Politico from White House', 'Trump bans CNN, MS NOW and Politico from White House'],
    ['Urgent: Trump claims deal with Denmark, Greenland giving U.S. control', "Trump says Denmark to give US 'permanent control' over Greenland"],
    ['Urgent: Trump claims deal with Denmark, Greenland giving U.S. control', 'US and Denmark reach deal over Greenland after Trump annexation threats'],
    ['US troop deaths in Iran war exceed Pentagon count by at least 30', 'U.S. troop deaths during Iran war exceed Pentagon count by dozens'],
    ['Trump signs broad Russia sanctions bill', 'Trump Signs Russia Sanctions Bill, Clears Way For 100% Tariffs'],
    ['Kohat Police Lines attack: 8 terrorists killed', '8 terrorists killed in Kohat police lines attack'],
  ];
  const different = [
    ['Earthquake of magnitude 7.1 hits Japan', 'Earthquake of magnitude 6.2 hits Turkey'],
    ['Explosion kills 12 at market in Kabul', 'Explosion kills 9 at market in Lagos'],
    ['Trump says tariffs on China will rise next month', 'Trump says Iran nuclear talks will resume'],
    ['Russia strikes Kyiv overnight, 5 killed', 'Russia holds parliamentary vote in occupied areas'],
    ['Saudi Arabia issues first air raid alerts for Riyadh', 'Ebola outbreak reaches new areas in Congo'],
  ];
  for (const [a, b] of same) it(`same: ${a.slice(0, 40)}…`, () => assert.ok(sameStory(fp(a), fp(b)) && sameStory(fp(b), fp(a))));
  for (const [a, b] of different) it(`distinct: ${a.slice(0, 40)}…`, () => assert.ok(!sameStory(fp(a), fp(b)) && !sameStory(fp(b), fp(a))));
});

describe('recordLiveActivity — list a card-carried critical without pushing it', () => {
  it('posts the ceded banner\'s content to the record endpoint only, once', async () => {
    const fetchImpl = fakeFetch({ json: { nid: 'n1' } });
    const { dispatcher } = makeDispatcher({}, { fetchImpl });
    const result = await dispatcher.recordLiveActivity(CRITICAL);
    assert.deepEqual(result, { action: 'recorded', nid: 'n1' });
    assert.equal(fetchImpl.calls.length, 1);
    const [{ url, body }] = fetchImpl.calls;
    assert.equal(url, 'https://example.test/api/push/record');
    assert.deepEqual(Object.keys(body).sort(), ['alert', 'audience', 'route']);
    assert.equal(body.alert.title.en, 'WORLD ALERT');
    assert.equal(body.alert.body, CRITICAL.title);
    assert.equal(body.alert.subtitle, 'Reuters');
    assert.deepEqual(body.audience.priority, ['high', 'medium', 'low']);
    assert.equal(body.audience.includeUnsetPriority, true);
    assert.deepEqual(body.route, { type: 'article', url: CRITICAL.link, title: CRITICAL.title });
    // No broadcast guard is touched: the story still has its dedup, gap and caps.
    assert.equal((await dispatcher.observe(CRITICAL)).action, 'sent');
  });

  it('does nothing in dry-run or when disabled, and never throws', async () => {
    const dry = makeDispatcher({ BROADCAST_PUSH_DRY_RUN: '1' });
    assert.equal((await dry.dispatcher.recordLiveActivity(CRITICAL)).action, 'dry-run');
    assert.equal(dry.fetchImpl.calls.length, 0);
    const off = makeDispatcher({ BROADCAST_PUSH_ENABLED: '0' });
    assert.equal((await off.dispatcher.recordLiveActivity(CRITICAL)).action, 'disabled');
    const down = makeDispatcher({}, { fetchImpl: fakeFetch({ throws: new Error('net down') }) });
    assert.equal((await down.dispatcher.recordLiveActivity(CRITICAL)).action, 'error');
    const missing = makeDispatcher({}, { fetchImpl: fakeFetch({ status: 404 }) });
    assert.deepEqual(await missing.dispatcher.recordLiveActivity(CRITICAL), { action: 'error', status: 404 });
  });
});
