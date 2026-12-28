#!/usr/bin/env node
'use strict';

/**
 * A World Alert Live Activity raised by hand, for a story the desk calls major.
 *
 * The relay raises cards on its own from the classifier (ais-relay.cjs,
 * liveActivityObserve). This is the editor's way to raise one now, for a
 * Discover article or for a plain headline. It goes through the relay's own
 * dispatcher (lib/live-activity-dispatch.cjs), so the card is the active one
 * in Redis exactly as if the relay had started it: the previous card is ended,
 * the relay updates/ends this one on its usual sweep (60 min idle), readers
 * with Push Alerts off are skipped.
 *
 * What "major" overrides — OUR limits only:
 *   - the 30-minute start cooldown (cleared before the start, then stamped
 *     again, so the relay holds its next card for 30 minutes)
 *   - one-active-card: the running card is superseded
 *   - the relay's daily start cap (LIVE_ACTIVITY_DAILY_START_CAP): that cap is
 *     what keeps room in each device's iOS budget for this script
 *   - with --again, the 36-hour "already started" marker of this same headline
 * What it cannot override: iOS's own push-to-start budget. A device that has
 * used it up drops the start silently (APNs still answers 200). Those readers
 * are reached by the ordinary push, which has no such budget.
 *
 * Runs on the desk's Mac, with the landing repo's .env (APNs key, Redis REST,
 * Mongo for the opted-out list). Nothing is sent without --send.
 *
 *   node scripts/live-activity-major.cjs --slug <discover-article-slug>            # what would go
 *   node scripts/live-activity-major.cjs --slug <discover-article-slug> --send
 *   node scripts/live-activity-major.cjs --title "Headline" [--link https://…] [--location Cuba] --send
 *
 *   --to <revenueCatId|token>   only this reader's device(s): a test, no Redis state is written
 *   --again                     send although this headline already started a card in the last 36 h
 *   --defer-untranslated --state <file>
 *                               languages whose translation is on its way are left out and written to
 *                               <file>; everyone else gets the card now (the Telegram desk's "major")
 *   --rest --state <file>       the card for the languages left out, with the headlines current by now;
 *                               nothing is sent if that card is no longer the active one
 *   --source <name>             default "World Monitor"
 *   --landing <dir>             the landing repo (default ../monitor-landing-web next to this repo)
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
function option(name) {
  const i = args.indexOf(name);
  if (i >= 0 && args[i + 1] && !args[i + 1].startsWith('--')) return args[i + 1].trim();
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1).trim() : undefined;
}
function fail(message) {
  console.error(`live-activity-major: ${message}`);
  process.exit(1);
}

const LANDING = path.resolve(option('--landing') || path.join(__dirname, '..', '..', 'monitor-landing-web'));
const SEND = flag('--send');

function readEnv(file) {
  const env = {};
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { fail(`cannot read ${file}`); }
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return env;
}

const env = readEnv(path.join(LANDING, '.env'));
for (const key of ['APNS_P8', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'MONGODB_URI', 'MONGODB_DB']) {
  if (!env[key]) fail(`${key} is missing in ${LANDING}/.env`);
}

// The start must carry its alert: a silent start does not render (see
// START_ALERT history in lib/apns-live-activity.cjs). Read at module load.
process.env.LIVE_ACTIVITY_START_ALERT = '1';
const { createApnsLiveActivitySender, deriveAlertId, buildContentState, maskToken } = require('./lib/apns-live-activity.cjs');
const {
  KEY_ACTIVE, KEY_LANG, KEY_RC, KEY_LAST_START, KEY_PUSH_TO_START, KEY_STARTED_PREFIX,
  createLiveActivityDispatcher, createUpstashCommandClient, startedKey,
} = require('./lib/live-activity-dispatch.cjs');
const { createHash } = require('node:crypto');

/** A device language ("pt", "zh") as the Discover content language it reads. */
const contentLanguage = (lang) => ({ pt: 'pt-BR', zh: 'zh-Hans' })[lang] || lang;

/** Same normalisation as startedLinkKey() in the dispatcher (not exported there). */
function startedLinkKey(link) {
  const normalized = String(link || '').trim().toLowerCase().replace(/[?#].*$/, '').replace(/\/+$/, '');
  return normalized ? `${KEY_STARTED_PREFIX}link:${createHash('sha256').update(normalized).digest('hex').slice(0, 24)}` : '';
}

/** The RevenueCat ids whose every device has Push Alerts off: pages/api/push/opted-out.ts, read straight from Mongo. */
async function optedOutIds() {
  const { MongoClient } = createRequire(path.join(LANDING, 'package.json'))('mongodb');
  const client = await MongoClient.connect(env.MONGODB_URI);
  try {
    const rows = await client.db(env.MONGODB_DB).collection('devices').aggregate([
      { $match: { revenueCatId: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$revenueCatId', on: { $max: { $cond: [{ $eq: ['$notificationsEnabled', false] }, 0, 1] } } } },
      { $match: { on: 0 } },
      { $project: { _id: 1 } },
    ]).toArray();
    return new Set(rows.map((r) => r._id));
  } finally {
    await client.close();
  }
}

/** The card's words: from the article (its push title, per language) or from the command line. */
function cardWords() {
  const slug = option('--slug');
  if (slug) {
    if (!/^[a-z0-9-]{1,120}$/.test(slug)) fail('--slug is not a Discover slug');
    let words;
    try {
      words = JSON.parse(execFileSync('npm', ['run', '-s', 'discover:cli', '--', 'push-words', slug], { cwd: LANDING, encoding: 'utf8', timeout: 90_000 }));
    } catch (e) {
      fail(`could not read the article's words: ${String(e.stderr || e.message).trim().split('\n').pop()}`);
    }
    const titles = { en: words.en.title };
    for (const [lang, w] of Object.entries(words.langs || {})) if (w && w.title) titles[lang] = w.title;
    return {
      title: words.en.title,
      titles,
      // The languages the landing translates every article into: the ones worth waiting for.
      translated: Array.isArray(words.priority) ? words.priority : [],
      location: option('--location') || words.en.topic || null,
      // The landing repo owns the site's address; no host is named here (the relay build catalogues every host in scripts/).
      link: typeof words.link === 'string' ? words.link : '',
    };
  }
  const title = option('--title');
  if (!title) fail('give --slug <discover-article-slug> or --title "Headline"');
  return { title, titles: { en: title }, translated: [], location: option('--location') || null, link: option('--link') || '' };
}

/** One line for the caller (the desk's job reads it); the rest of the output is for a person. */
const summary = (o) => console.log(`SUMMARY ${JSON.stringify(o)}`);

async function main() {
  const words = cardWords();
  const source = option('--source') || 'World Monitor';
  const stateFile = option('--state');
  const rest = flag('--rest');
  const defer = flag('--defer-untranslated');
  if ((rest || defer) && !stateFile) fail('--rest and --defer-untranslated need --state <file>');
  let state = null;
  if (rest) {
    try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { fail(`cannot read ${stateFile}`); }
    if (!state || !state.alertId || !Array.isArray(state.deferred)) fail(`${stateFile} is not a state file of this script`);
  }
  // The second wave belongs to the card the first one started, whatever the headline reads by now.
  const alertId = state ? state.alertId : deriveAlertId(words.link, words.title);
  const redis = createUpstashCommandClient({ url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN, timeoutMs: 15_000 });
  const translate = async (_title, langs) => Object.fromEntries(langs.map((l) => [l, words.titles[contentLanguage(l)] || words.titles.en]));

  // What is there now: tokens, who is skipped, which languages read their own headline.
  const [tokens, activeRaw, lastStart, started] = await redis.pipeline([
    ['ZRANGE', KEY_PUSH_TO_START, '0', '-1'],
    ['GET', KEY_ACTIVE],
    ['GET', KEY_LAST_START],
    ['GET', startedKey(alertId)],
  ]);
  if (!Array.isArray(tokens) || tokens.length === 0) fail('no push-to-start tokens in Redis');
  const [langs, rcs] = await redis.pipeline([['HMGET', KEY_LANG, ...tokens], ['HMGET', KEY_RC, ...tokens]]);
  const off = await optedOutIds();
  const kept = tokens.filter((_, i) => !(typeof rcs[i] === 'string' && off.has(rcs[i])));
  const byLang = {};
  tokens.forEach((t, i) => {
    if (typeof rcs[i] === 'string' && off.has(rcs[i])) return;
    const lang = typeof langs[i] === 'string' && /^[a-z]{2,3}$/.test(langs[i]) ? langs[i] : 'en';
    byLang[lang] = (byLang[lang] || 0) + 1;
  });
  let active = null;
  try { active = activeRaw ? (typeof activeRaw === 'string' ? JSON.parse(activeRaw) : activeRaw) : null; } catch { active = null; }

  // Left for the second wave: a language the landing translates whose headline is not there yet.
  const waits = (lang) => lang !== 'en' && !words.titles[contentLanguage(lang)] && words.translated.includes(contentLanguage(lang));
  const deferred = defer ? Object.keys(byLang).filter(waits) : [];
  const own = Object.keys(byLang).filter((l) => l === 'en' || words.titles[contentLanguage(l)]);
  const english = Object.keys(byLang).filter((l) => !own.includes(l));
  const count = (ls) => ls.sort((a, b) => byLang[b] - byLang[a]).map((l) => `${l} ${byLang[l]}`).join(', ');
  console.log(`Card:     ${words.title}`);
  if (words.titles.tr) console.log(`          tr: ${words.titles.tr}`);
  console.log(`          ${[words.location, source].filter(Boolean).join(' · ')}${words.link ? `  →  ${words.link}` : ''}`);
  console.log(`Devices:  ${kept.length} of ${tokens.length} push-to-start tokens (${tokens.length - kept.length} skipped: Push Alerts off)`);
  console.log(`          own language: ${count(own) || '-'}`);
  if (english.length) console.log(`          in English (no current translation): ${count(english.filter((l) => !deferred.includes(l))) || '-'}`);
  if (deferred.length) console.log(`          later, once translated: ${count(deferred)}`);
  if (rest) console.log(`          this run: only ${state.deferred.join(', ')} (left out of the first wave)`);
  console.log(`Now:      ${active ? `active card "${String(active.title).slice(0, 70)}" (${Math.round((Date.now() - Number(active.startedAtMs)) / 60000)} min old) will be ended` : 'no active card'}`
    + `${lastStart ? `; last start ${Math.round((Date.now() - Number(lastStart)) / 60000)} min ago (cooldown overridden)` : ''}`);
  if (started && !flag('--again')) console.log('          this headline already started a card in the last 36 h: add --again to send it once more');

  const sender = createApnsLiveActivitySender({
    env: {
      APNS_TEAM_ID: env.APNS_TEAM_ID,
      APNS_KEY_ID: env.APNS_KEY_ID,
      APNS_AUTH_KEY: env.APNS_P8,
      APNS_BUNDLE_ID: env.APNS_TOPIC,
      APNS_ENVIRONMENT: env.APNS_ENV === 'sandbox' ? 'sandbox' : 'production',
    },
    log: console,
  });
  if (!sender.enabled) fail('APNs is not configured');

  // A test to one reader: straight to their token(s), nothing written to Redis.
  const to = option('--to');
  if (to) {
    const mine = tokens.filter((t, i) => t === to || rcs[i] === to);
    if (!mine.length) fail(`no push-to-start token for ${to}`);
    console.log(`Test:     ${mine.length} token(s) of ${to}`);
    if (!SEND) return console.log('Dry run: nothing sent. Add --send.');
    for (const token of mine) {
      const lang = langs[tokens.indexOf(token)] || 'en';
      const contentState = buildContentState({ title: words.titles[contentLanguage(lang)] || words.title, source, location: words.location, link: words.link, reports: 1 });
      const r = await sender.sendStart(token, { alertId: `test-${Date.now()}`, startedAt: Math.floor(Date.now() / 1000), contentState });
      console.log(`  ${maskToken(token)} ${lang}: ${r.ok ? 'APNs 200' : `failed ${r.status} ${r.reason || ''}`}`);
    }
    return;
  }

  if (!SEND) return console.log('Dry run: nothing sent. Add --send.');

  // Second wave: the same card (id and start time) for the languages that waited. Straight to APNs,
  // no Redis state: the relay already holds this card as the active one.
  if (rest) {
    if (!active || active.alertId !== alertId) {
      console.log('The card is no longer the active one: nothing sent.');
      return summary({ wave: 'rest', sent: 0, attempted: 0, skipped: 'not-active' });
    }
    const wanted = new Set(state.deferred);
    const targets = tokens.filter((t, i) => kept.includes(t) && wanted.has(typeof langs[i] === 'string' ? langs[i] : 'en'));
    let sent = 0;
    const english = new Set();
    for (const token of targets) {
      const lang = langs[tokens.indexOf(token)];
      const title = words.titles[contentLanguage(lang)];
      if (!title) english.add(lang);
      const contentState = buildContentState({ title: title || words.title, source, location: words.location, link: words.link, reports: 1 });
      const r = await sender.sendStart(token, { alertId, startedAt: active.startedAt, contentState });
      if (r.ok) sent += 1;
    }
    console.log(`Result:   second wave sent to ${sent}/${targets.length} tokens`);
    return summary({ wave: 'rest', sent, attempted: targets.length, english: [...english] });
  }

  if (started && !flag('--again')) {
    summary({ wave: 'first', sent: 0, attempted: 0, failed: 'already-started' });
    fail('already started (see above)');
  }

  // Our own limits, lifted for a major story: the start cooldown, and with --again this headline's marker.
  const clear = [['DEL', KEY_LAST_START]];
  if (flag('--again')) {
    clear.push(['DEL', startedKey(alertId)]);
    if (startedLinkKey(words.link)) clear.push(['DEL', startedLinkKey(words.link)]);
  }
  await redis.pipeline(clear);

  const dispatcher = createLiveActivityDispatcher({ redis, sender, translate, optedOut: async () => off, dailyStartCap: 0, log: console });
  const result = await dispatcher.observeCriticalAlert(
    { title: words.title, link: words.link, source, location: words.location, reports: 1 },
    deferred.length ? { only: (lang) => !deferred.includes(lang) } : {},
  );
  console.log(`Result:   ${JSON.stringify(result)}`);
  if (result.action !== 'started') {
    process.exitCode = 1;
    return summary({ wave: 'first', sent: 0, attempted: 0, failed: result.reason || result.action });
  }
  if (deferred.length) fs.writeFileSync(stateFile, JSON.stringify({ alertId, deferred, at: new Date().toISOString() }));
  summary({ wave: 'first', sent: result.sent, attempted: result.attempted, skipped: tokens.length - kept.length, deferred });
}

main().then(() => process.exit(process.exitCode || 0), (e) => { console.error(`live-activity-major: ${e?.message || e}`); process.exit(1); });
