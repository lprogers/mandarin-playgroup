/**
 * Mandarin, Cantonese and Chinese-cultural kids' programs from Bay Area
 * library systems that run on BiblioCommons (San Mateo County, Alameda
 * County, Oakland, San José).
 *
 * Their event pages are a JavaScript app, but the app reads a public JSON
 * gateway, which is what this calls:
 *
 *   https://gateway.bibliocommons.com/v2/libraries/{lib}/events/search?q=…
 *
 * Response shape (checked Dec 2026 against smcl):
 *   events.results            → event ids, in date order
 *   events.pagination         → { count, page, pages, limit }
 *   entities.events[id]       → { id, seriesId, definition: { start, end,
 *                                  title, branchLocationId, audienceIds,
 *                                  isCancelled, … } }
 *   entities.locations[id]    → { name, … }          e.g. "1M" → "Millbrae"
 *   entities.eventAudiences[id] → { name }
 *   definition.start / end    → local wall-clock, no offset: "2026-12-27T10:30"
 *
 * Recurring storytimes come through here as one event per date, so the
 * calendar follows each library's own schedule (skipped weeks, holidays,
 * cancellations) instead of a hand-kept rule.
 *
 * ⚠️ Written against the response shape above, but the build sandbox can't
 * reach bibliocommons.com, so the first GitHub Actions run is the live test.
 * A shape change shows up as "0 events parsed" and quarantines this source;
 * it never blanks the calendar.
 */

const LIBRARIES = [
  { slug: 'smcl', label: 'San Mateo County Libraries' },
  { slug: 'aclibrary', label: 'Alameda County Library' },
  { slug: 'oaklandlibrary', label: 'Oakland Public Library' },
  { slug: 'sjpl', label: 'San José Public Library' },
];

const QUERIES = ['mandarin', 'cantonese', 'chinese', 'lunar new year'];

const MANDARIN = /mandarin|國語|国语|普通话|普通話|華語|华语/i;
const CANTONESE = /cantonese|廣東話|广东话|粵語|粤语/i;
const CHINESE = /chinese|lunar new year|lion danc|moon festival|mid-autumn|中文|中英/i;

/* Kids' programs only. Audience names differ by system ("Children",
   "Babies & Toddlers", "Families", "Preschool", "All Ages"); a storytime or
   family title also counts when the audience is missing. */
const KID_AUDIENCE = /child|kid|famil|baby|babies|toddler|preschool|all ages|school age/i;
const KID_TITLE = /storytime|story time|故事|family|families|stay and play|lion danc/i;
const ADULT_ONLY = /conversation|club|for adults|\besl\b|english learners|citizenship|tax|book group|book club/i;

/** US DST: second Sunday in March → first Sunday in November. */
function pacificOffset(y, m, d) {
  const secondSunMarch = (() => {
    const f = new Date(Date.UTC(y, 2, 1));
    return 1 + ((7 - f.getUTCDay()) % 7) + 7;
  })();
  const firstSunNov = (() => {
    const f = new Date(Date.UTC(y, 10, 1));
    return 1 + ((7 - f.getUTCDay()) % 7);
  })();
  const after = m > 3 || (m === 3 && d >= secondSunMarch);
  const before = m < 11 || (m === 11 && d < firstSunNov);
  return after && before ? '-07:00' : '-08:00';
}

/** "2026-12-27T10:30" (Pacific wall clock) → "2026-12-27T10:30:00-08:00". */
export function toPacificIso(local) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(local || '');
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00${pacificOffset(+m[1], +m[2], +m[3])}`;
}

/** Which language tag an event carries, or null if it isn't Chinese-related. */
export function classify(text) {
  const md = MANDARIN.test(text), ct = CANTONESE.test(text);
  if (md && ct) return 'mandarin-cantonese';
  if (md) return 'mandarin';
  if (ct) return 'cantonese';
  if (CHINESE.test(text)) return 'chinese';
  return null;
}

/** Turn one gateway response into calendar events. Exported for testing. */
export function parseSearch(doc, lib, { from, to } = {}) {
  const out = [];
  const ents = doc?.entities || {};
  const ids = doc?.events?.results || [];
  for (const id of ids) {
    const ev = ents.events?.[id];
    const def = ev?.definition;
    if (!def || def.isCancelled) continue;

    const title = String(def.title || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    if (!title || ADULT_ONLY.test(title)) continue;

    const audiences = (def.audienceIds || [])
      .map((a) => ents.eventAudiences?.[a]?.name || '')
      .join(' ');
    if (!KID_AUDIENCE.test(audiences) && !KID_TITLE.test(title)) continue;

    const cultural = classify(title);
    if (!cultural) continue; // matched the search only in its description

    const start = toPacificIso(def.start);
    if (!start) continue;
    const t = new Date(start);
    if (from && t < from) continue;
    if (to && t > to) continue;

    const branch = ents.locations?.[def.branchLocationId]?.name || '';
    out.push({
      id: `bc-${lib.slug}-${id}`,
      kind: /lunar new year|lion danc/i.test(title) ? 'culture' : 'library',
      title,
      venue: branch ? `${/librar/i.test(branch) ? branch : `${branch} Library`} · ${lib.label}` : lib.label,
      start,
      end: toPacificIso(def.end),
      url: `https://${lib.slug}.bibliocommons.com/v2/events/${id}`,
      cultural,
      source: 'bibliocommons',
    });
  }
  return out;
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'mandarinplaygroup-calendar/1.0 (+https://mandarinplaygroup.com)',
      Accept: 'application/json',
    },
  });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

export async function fetchBibliocommonsEvents({ log, from = new Date(), to, maxPages = 6 } = {}) {
  const byId = new Map();
  const errors = [];
  let anyOk = false;

  for (const lib of LIBRARIES) {
    for (const q of QUERIES) {
      try {
        for (let page = 1; page <= maxPages; page++) {
          const url = `https://gateway.bibliocommons.com/v2/libraries/${lib.slug}/events/search` +
            `?q=${encodeURIComponent(q)}&limit=50&page=${page}`;
          const doc = await fetchJson(url);
          if (!doc || typeof doc !== 'object' || doc.error) throw new Error('unexpected response shape');
          anyOk = true;
          // A search with no matches comes back without events/entities.
          if (!doc.events?.results?.length) break;
          for (const e of parseSearch(doc, lib, { from, to })) byId.set(e.id, e);
          const pages = doc.events.pagination?.pages || 1;
          if (page >= pages) break;
        }
      } catch (err) {
        errors.push(`${lib.slug} "${q}": ${err.message}`);
      }
    }
  }

  if (!anyOk) throw new Error(`All BiblioCommons requests failed — ${errors.slice(0, 4).join('; ')}`);
  if (errors.length && log) log(`  bibliocommons: ${errors.length} request(s) failed: ${errors.slice(0, 4).join('; ')}`);

  const events = [...byId.values()].sort((a, b) => a.start.localeCompare(b.start));
  if (log) {
    const per = LIBRARIES.map((l) => `${l.slug}:${events.filter((e) => e.id.startsWith(`bc-${l.slug}-`)).length}`);
    log(`  bibliocommons: ${events.length} events (${per.join(' ')})`);
  }
  return events;
}
