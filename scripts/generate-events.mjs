#!/usr/bin/env node
/**
 * Regenerates events.json.
 *
 * Design rule: a source that fails must never silently shrink the calendar.
 * Parents plan around this. An empty Saturday that should have three events is
 * worse than a stale Saturday, because "nothing listed" reads as fact.
 *
 * So: each source either succeeds or is quarantined. A quarantined source's
 * events are carried over from the previous events.json, and the run exits
 * non-zero so the GitHub Action emails you. The file on disk is always
 * complete and always valid.
 *
 *   node scripts/generate-events.mjs              # write events.json
 *   node scripts/generate-events.mjs --dry-run    # print a summary, write nothing
 *
 * Env:
 *   PARTIFUL_MODE=auto|manual   default auto; manual skips the fetcher
 *   HORIZON_DAYS=120            how far ahead to generate
 *   ANTHROPIC_API_KEY           enables the Chinese cultural events source;
 *                               that source is quarantined (not a hard
 *                               failure) when it's unset
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expand } from './lib/recurrence.mjs';
import { fetchPlaygroups, fetchPastPlaygroups } from './sources/partiful.mjs';
import { fetchSfplEvents } from './sources/sfpl.mjs';
import { fetchChineseCultureEvents } from './sources/chinese-culture.mjs';
import { fetchBibliocommonsEvents } from './sources/bibliocommons.mjs';
import { renderList, renderJsonLd, injectBetween } from './lib/prerender.mjs';
import { dedupeAcrossSources } from './lib/dedupe.mjs';
import { renderPlaydateCards, renderPastPlaydateCards } from './lib/playdates.mjs';
import { renderFamilyWeek } from './lib/familyweek.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, 'events.json');
const DRY = process.argv.includes('--dry-run');
const HORIZON = Number(process.env.HORIZON_DAYS || 120);
const PARTIFUL_MODE = process.env.PARTIFUL_MODE || 'auto';

const log = (m) => console.log(m);
const readJson = (p) => JSON.parse(readFileSync(resolve(ROOT, p), 'utf8'));

/** Previous output, used to carry over any source that fails this run. */
function loadPrevious() {
  if (!existsSync(OUT)) return null;
  try {
    const doc = JSON.parse(readFileSync(OUT, 'utf8'));
    return Array.isArray(doc.events) ? doc : null;
  } catch {
    return null;
  }
}

function validate(events) {
  const problems = [];
  const ids = new Set();
  for (const e of events) {
    const where = e.id || e.title || '(unidentified)';
    if (!e.id) problems.push(`missing id: ${e.title}`);
    else if (ids.has(e.id)) problems.push(`duplicate id: ${e.id}`);
    else ids.add(e.id);
    if (!e.title) problems.push(`missing title: ${where}`);
    if (!e.start || isNaN(new Date(e.start))) problems.push(`bad start: ${where}`);
    if (e.end && isNaN(new Date(e.end))) problems.push(`bad end: ${where}`);
    if (e.url && !/^https?:\/\//i.test(e.url)) problems.push(`non-http url: ${where}`);
    if (!['playgroup', 'library', 'swim', 'music', 'culture', 'family'].includes(e.kind)) {
      problems.push(`unknown kind "${e.kind}": ${where}`);
    }
  }
  return problems;
}

/**
 * SFPL runs ~25 branches, most with their own weekly Families/Preschoolers
 * storytime — pulled unfiltered that's 20-30+ near-duplicate listings on a
 * busy day. Narrow it to Families/Preschoolers storytimes, capped per day,
 * plus two things that always get through regardless of the cap: Main branch
 * storytimes, and any Chinese/Mandarin-tagged programming (the reason this
 * source exists at all).
 */
function filterSfplEvents(events, { maxPerDay = 8 } = {}) {
  const isStorytime = (e) => /storytime/i.test(e.title);
  const isFamiliesOrPreschoolers = (e) => /famil|preschool/i.test(e.title);
  const isCanceled = (e) => /cancel+ed|postponed/i.test(e.title);
  const isMain = (e) => /^main /i.test(e.venue);

  const always = events.filter(
    (e) => !isCanceled(e) && (e.cultural || (isStorytime(e) && isMain(e)))
  );
  const alwaysIds = new Set(always.map((e) => e.id));

  const candidates = events.filter(
    (e) =>
      !alwaysIds.has(e.id) &&
      isStorytime(e) &&
      isFamiliesOrPreschoolers(e) &&
      !isCanceled(e)
  );

  const byDay = new Map();
  for (const e of candidates) {
    const day = e.start.slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(e);
  }
  const capped = [];
  for (const dayEvents of byDay.values()) {
    dayEvents.sort((a, b) => a.start.localeCompare(b.start));
    capped.push(...dayEvents.slice(0, maxPerDay));
  }

  return [...always, ...capped].sort((a, b) => a.start.localeCompare(b.start));
}

async function main() {
  const previous = loadPrevious();
  const today = new Date();
  const horizon = new Date(today);
  horizon.setDate(horizon.getDate() + HORIZON);

  const collected = [];
  const quarantined = [];

  // ── Recurring rules ────────────────────────────────────────────────────
  // Pure computation, no network. If this throws, something is wrong with the
  // rules file itself and the run should stop outright.
  const { rules } = readJson('data/recurring.json');
  const recurring = expand(rules, today, horizon);
  collected.push(...recurring);
  log(`recurring    ${String(recurring.length).padStart(4)} events from ${rules.length} rules`);

  /* Hand-maintained schedules go stale. Rather than trusting anyone to
     remember a date, surface it: rules expiring within two weeks are reported
     every run, and the Action's failure email is the reminder. */
  const expiring = [];
  for (const r of rules) {
    if (!r.until) continue;
    const [uy, um, ud] = r.until.split('-').map(Number);
    const daysLeft = Math.round((new Date(uy, um - 1, ud) - today) / 86400000);
    if (daysLeft <= 14) expiring.push({ id: r.id, until: r.until, daysLeft });
  }
  if (expiring.length) {
    const soonest = Math.min(...expiring.map((e) => e.daysLeft));
    const venues = [...new Set(expiring.map((e) => e.id.split('-')[0]))].join(', ');
    log(`\n⚠  ${expiring.length} rule(s) expire in ${soonest} day(s): ${venues}`);
    log(`   After that they stop appearing. Update data/recurring.json.`);
    quarantined.push({
      source: 'recurring-rules',
      reason: `${expiring.length} rule(s) expire within ${soonest} day(s) (${venues}) — refresh the schedule and update the "until" dates in data/recurring.json.`,
    });
  }

  // ── Playgroups ─────────────────────────────────────────────────────────
  if (PARTIFUL_MODE === 'manual') {
    const manual = readJson('data/playgroups.json').events.map((e) => ({
      ...e, kind: 'playgroup', cultural: 'mandarin', source: 'manual',
    }));
    collected.push(...manual);
    log(`playgroups   ${String(manual.length).padStart(4)} events (manual mode)`);
  } else {
    try {
      const pg = await fetchPlaygroups({ log });
      collected.push(...pg);
      log(`playgroups   ${String(pg.length).padStart(4)} events from Partiful`);
    } catch (err) {
      quarantined.push({ source: 'partiful', reason: err.message });
      const carried = (previous?.events || []).filter(
        (e) => e.kind === 'playgroup' && new Date(e.start) >= today
      );
      if (carried.length) {
        collected.push(...carried);
        log(`playgroups   ${String(carried.length).padStart(4)} events CARRIED OVER — Partiful failed`);
      } else {
        const manual = readJson('data/playgroups.json').events
          .filter((e) => new Date(e.start) >= today)
          .map((e) => ({ ...e, kind: 'playgroup', cultural: 'mandarin', source: 'manual-fallback' }));
        collected.push(...manual);
        log(`playgroups   ${String(manual.length).padStart(4)} events from manual fallback — Partiful failed`);
      }
    }
  }

  // Always-include playgroups (data/extra-playgroups.json): for events the
  // Partiful profile fetch doesn't list. Skips anything already collected
  // (matched by URL) and anything already over.
  try {
    const extras = readJson('data/extra-playgroups.json').events || [];
    const have = new Set(collected.filter((e) => e.kind === 'playgroup').map((e) => e.url));
    const add = extras
      .filter((e) => !have.has(e.url) && new Date(e.end || e.start) >= today)
      .map((e) => ({ ...e, kind: 'playgroup', cultural: 'mandarin', source: 'extra' }));
    collected.push(...add);
    if (add.length) log(`playgroups   ${String(add.length).padStart(4)} extra events from data/extra-playgroups.json`);
  } catch (err) {
    if (err.code !== 'ENOENT') log(`extra-playgroups.json skipped: ${err.message}`);
  }

  // Parents-only events (e.g. a night out) aren't playdates. Their details in
  // data/extra-playgroups.json replace the Partiful profile's version, which
  // would otherwise be labelled as a kids' playdate.
  let parentsOnly = new Map();
  try {
    parentsOnly = new Map((readJson('data/extra-playgroups.json').events || [])
      .filter((e) => e.parentsOnly).map((e) => [e.url, e]));
  } catch (err) {
    if (err.code !== 'ENOENT') log(`parents-only details skipped: ${err.message}`);
  }
  const applyParentsOnly = (e) => {
    const own = e.kind === 'playgroup' && parentsOnly.get(e.url);
    if (own) Object.assign(e, own, { cultural: null });
  };
  collected.forEach(applyParentsOnly);

  // Special-event tags (storytime, music class) for the homepage badge.
  // data/special-events.json maps a Partiful URL to a key; it wins over
  // anything detected from the Partiful title. Unknown keys are ignored.
  const SPECIAL_KEYS = new Set(['storytime', 'music', 'nightout']);
  let specialByUrl = {};
  try {
    specialByUrl = readJson('data/special-events.json').events || {};
  } catch (err) {
    if (err.code !== 'ENOENT') log(`special-events.json skipped: ${err.message}`);
  }
  const tagSpecial = (e) => {
    if (e.kind !== 'playgroup') return;
    const key = specialByUrl[e.url] ?? e.special ?? null;
    if (SPECIAL_KEYS.has(key)) e.special = key; else delete e.special;
  };
  collected.forEach(tagSpecial);
  const specialCount = collected.filter((e) => e.special).length;
  if (specialCount) log(`special      ${String(specialCount).padStart(4)} playgroups tagged as special events`);

  // ── SFPL storytimes ────────────────────────────────────────────────────
  // SFPL runs ~25 branches, each with its own Families/Preschoolers storytime
  // most weeks — pulled in full that's 20-30+ near-duplicate listings on a
  // busy day. Keep it to a browsable subset: Families/Preschoolers storytimes
  // capped per day, plus anything that must never be dropped regardless of
  // the cap — Main branch storytimes (the flagship branch) and any
  // Chinese/Mandarin-tagged programming (the whole reason this source exists).
  try {
    const sfplRaw = await fetchSfplEvents({ log });
    const sfpl = filterSfplEvents(sfplRaw);
    collected.push(...sfpl);
    log(`sfpl         ${String(sfpl.length).padStart(4)} events (of ${sfplRaw.length} fetched)`);
  } catch (err) {
    quarantined.push({ source: 'sfpl', reason: err.message });
    const carried = (previous?.events || []).filter(
      (e) => e.source === 'sfpl' && new Date(e.start) >= today
    );
    collected.push(...carried);
    log(`sfpl         ${String(carried.length).padStart(4)} events CARRIED OVER — fetch failed`);
  }

  // SFPL's feed keeps weekly storytimes on holidays when every branch is
  // closed. Drop them, whether freshly fetched or carried over.
  try {
    const closed = new Set(readJson('data/library-closures.json').dates || []);
    const open = collected.filter((e) => !(e.source === 'sfpl' && closed.has(e.start.slice(0, 10))));
    const dropped = collected.length - open.length;
    if (dropped) {
      collected.length = 0;
      collected.push(...open);
      log(`sfpl         ${String(dropped).padStart(4)} events dropped — library closed that day`);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  // ── Chinese cultural events ──────────────────────────────────────────
  // LLM-extracted from a curated list of orgs' own event pages — see
  // sources/chinese-culture.mjs for why this doesn't use CSS selectors.
  // Needs ANTHROPIC_API_KEY; quarantines (not a hard failure) without it.
  try {
    const culture = await fetchChineseCultureEvents({ log, today });
    collected.push(...culture);
    log(`culture      ${String(culture.length).padStart(4)} events`);
  } catch (err) {
    quarantined.push({ source: 'chinese-culture', reason: err.message });
    const carried = (previous?.events || []).filter(
      (e) => e.source === 'chinese-culture' && new Date(e.start) >= today
    );
    collected.push(...carried);
    log(`culture      ${String(carried.length).padStart(4)} events CARRIED OVER — fetch failed`);
  }

  // ── Bay Area library Mandarin/Cantonese programs ─────────────────────
  // San Mateo County, Alameda County, Oakland and San José libraries, read
  // from BiblioCommons' JSON gateway. Each library's own dates, so recurring
  // storytimes follow their real schedule. See sources/bibliocommons.mjs.
  try {
    const bc = await fetchBibliocommonsEvents({ log, from: today, to: horizon });
    collected.push(...bc);
    log(`bibliocommons ${String(bc.length).padStart(3)} events`);
  } catch (err) {
    quarantined.push({ source: 'bibliocommons', reason: err.message });
    const carried = (previous?.events || []).filter(
      (e) => e.source === 'bibliocommons' && new Date(e.start) >= today
    );
    collected.push(...carried);
    log(`bibliocommons ${String(carried.length).padStart(3)} events CARRIED OVER — fetch failed`);
  }

  // ── Hand-checked cultural events ─────────────────────────────────────
  // data/cultural-events.json: festivals and parades confirmed on the
  // organizer's own site. Always included until they're over. The dedupe pass
  // below prefers these over the LLM-extracted copy of the same event.
  try {
    const curated = (readJson('data/cultural-events.json').events || [])
      .filter((e) => new Date(e.end || e.start) >= today)
      .map(({ _source, ...e }) => ({ ...e, kind: e.kind || 'culture', cultural: e.cultural || 'chinese', source: 'curated' }));
    collected.push(...curated);
    log(`curated      ${String(curated.length).padStart(4)} cultural events from data/cultural-events.json`);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  // ── Hand-checked family events ───────────────────────────────────────
  // data/family-events.json: museum family days, kids' shows and citywide
  // festivals, each confirmed on the organizer's own page. Shown under
  // "Museums & shows". Always included until they're over.
  try {
    const family = (readJson('data/family-events.json').events || [])
      .filter((e) => new Date(e.end || e.start) >= today)
      .map(({ _source, ...e }) => ({ ...e, kind: 'family', cultural: e.cultural || null, source: 'family' }));
    collected.push(...family);
    log(`family       ${String(family.length).padStart(4)} events from data/family-events.json`);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  // ── Family swim ────────────────────────────────────────────────────────
  // Not implemented. SF Rec & Park publishes pool schedules as per-pool PDFs
  // in DocumentCenter, with document IDs that change on every repost and
  // validity windows as short as two weeks. There is no feed to read. The
  // realistic options are recurrence rules in data/recurring.json, reviewed
  // when schedules turn over, or nothing. Not a stub — deliberately absent.

  // ── Cross-source dedupe ────────────────────────────────────────────────
  // Each source drops its own repeats; this catches the same real event
  // arriving from two different sources (e.g. a Mandarin storytime listed on
  // both sfpl.org and a cultural org's page). See lib/dedupe.mjs.
  {
    const { events: deduped, merged } = dedupeAcrossSources(collected);
    for (const { kept, dropped } of merged) {
      log(`  dedupe: kept ${kept.source} "${kept.title}" — dropped ${dropped.source} "${dropped.title}" (${kept.start.slice(0, 16)})`);
    }
    if (merged.length) log(`dedupe       ${String(merged.length).padStart(4)} cross-source duplicate(s) removed`);
    collected.length = 0;
    collected.push(...deduped);
  }

  // ── Validate ───────────────────────────────────────────────────────────
  const problems = validate(collected);
  if (problems.length) {
    console.error('\nValidation failed — events.json NOT written:');
    for (const p of problems.slice(0, 20)) console.error(`  ${p}`);
    if (problems.length > 20) console.error(`  …and ${problems.length - 20} more`);
    process.exit(1);
  }

  collected.sort((a, b) => new Date(a.start) - new Date(b.start));

  // ── Shrink guard ───────────────────────────────────────────────────────
  // A large drop usually means a source broke rather than a real schedule
  // change. Refuse to overwrite and let a human look.
  if (previous && previous.events.length > 0) {
    const ratio = collected.length / previous.events.length;
    if (ratio < 0.5) {
      console.error(
        `\nRefusing to write: event count fell from ${previous.events.length} to ` +
        `${collected.length} (${Math.round(ratio * 100)}%). That's a suspicious drop. ` +
        `Previous events.json left in place. Re-run with --force if the drop is real.`
      );
      if (!process.argv.includes('--force')) process.exit(1);
    }
  }

  const byKind = collected.reduce((a, e) => ({ ...a, [e.kind]: (a[e.kind] || 0) + 1 }), {});
  log(`\ntotal        ${collected.length} events through ${horizon.toISOString().slice(0, 10)}`);
  log(`by kind      ${Object.entries(byKind).map(([k, v]) => `${k}:${v}`).join('  ')}`);
  log(`linked       ${collected.filter((e) => e.url).length}/${collected.length}`);

  if (DRY) {
    log('\n--dry-run: nothing written.');
    return quarantined.length ? process.exit(1) : undefined;
  }

  writeFileSync(OUT, JSON.stringify({
    generated: new Date().toISOString(),
    note: 'Generated by scripts/generate-events.mjs — do not edit by hand. ' +
          'Edit data/recurring.json for recurring events; playgroups come from Partiful.',
    quarantined: quarantined.length ? quarantined : undefined,
    events: collected,
  }, null, 2) + '\n');
  log(`\nwrote ${OUT}`);

  // Pre-render the page so search engines see events as text, not as an empty
  // grid waiting on JavaScript.
  const PAGE = resolve(ROOT, 'calendar.html');
  if (existsSync(PAGE)) {
    let html = readFileSync(PAGE, 'utf8');
    html = injectBetween(html, 'EVENTS', renderList(collected, today, 21));
    html = injectBetween(html, 'JSONLD', renderJsonLd(collected, today, 60));
    writeFileSync(PAGE, html);
    log(`wrote ${PAGE}`);
  } else {
    log('calendar.html not found — skipped pre-render.');
  }

  // Same idea for the homepage's "Upcoming playdates" cards: generate them
  // from live data instead of hand-editing, so a playgroup that's already
  // happened can never linger there the way the Sep 12 Berkeley one did.
  //
  // The "See past playdates" history is a separate, best-effort fetch — it's
  // not part of the calendar or events.json, so a Partiful hiccup here
  // shouldn't quarantine the whole run. A failure just leaves that section
  // as it was on the previous run.
  let pastPlaygroups = null;
  try {
    pastPlaygroups = await fetchPastPlaygroups({ log });
    pastPlaygroups.forEach(applyParentsOnly);
    pastPlaygroups.forEach(tagSpecial);
    log(`past playgroups ${String(pastPlaygroups.length).padStart(4)} events`);
  } catch (err) {
    log(`past playgroups   fetch failed (${err.message}) — leaving homepage section as-is`);
  }

  const HOME = resolve(ROOT, 'index.html');
  if (existsSync(HOME)) {
    let html = readFileSync(HOME, 'utf8');
    html = injectBetween(html, 'PLAYDATES', renderPlaydateCards(collected, today));
    html = injectBetween(html, 'FAMILYWEEK', renderFamilyWeek(collected, new Date()));
    if (pastPlaygroups !== null) {
      html = injectBetween(html, 'PASTPLAYDATES', renderPastPlaydateCards(pastPlaygroups, today));
    }
    writeFileSync(HOME, html);
    log(`wrote ${HOME}`);
  } else {
    log('index.html not found — skipped playdate card pre-render.');
  }

  if (quarantined.length) {
    console.error('\nSources quarantined this run (previous data carried over):');
    for (const q of quarantined) console.error(`  ${q.source}: ${q.reason}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('\nGenerator failed:', err.message);
  process.exit(1);
});
