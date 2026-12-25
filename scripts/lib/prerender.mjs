/**
 * Pre-renders events into calendar.html so search engines see real text.
 *
 * Why this exists: the calendar builds itself from events.json in the browser.
 * Google can run JavaScript, but it does so on a slower, less reliable second
 * pass — so a JS-only calendar often gets indexed as an empty grid. This writes
 * the same events into the HTML at build time. The page ships with content;
 * the script then takes over for week navigation.
 *
 * It replaces the contents between marker comments, so calendar.html stays a
 * normal file you can hand-edit everywhere else.
 */

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MON = ['January','February','March','April','May','June','July','August','September','October','November','December'];

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Local wall-clock parts from an ISO string with an explicit offset. */
function parts(iso) {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  return { y: +m[1], mo: +m[2], d: +m[3], hh: +m[4], mm: +m[5] };
}

function clock(iso) {
  const { hh, mm } = parts(iso);
  const ap = hh >= 12 ? 'PM' : 'AM';
  const h = hh % 12 === 0 ? 12 : hh % 12;
  return `${h}:${String(mm).padStart(2, '0')} ${ap}`;
}

function dayKey(iso) {
  const { y, mo, d } = parts(iso);
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * A readable list of the next `days` days of events. This is the crawlable
 * content — plain headings and paragraphs, no grid, no JS. Visually hidden
 * once the script boots, because the interactive grid replaces it.
 */
export function renderList(events, today, days = 21) {
  const cutoff = new Date(today);
  cutoff.setDate(cutoff.getDate() + days);
  const cutoffKey = cutoff.toISOString().slice(0, 10);
  const todayKey = today.toISOString().slice(0, 10);

  const upcoming = events
    .filter((e) => dayKey(e.start) >= todayKey && dayKey(e.start) <= cutoffKey)
    .sort((a, b) => a.start.localeCompare(b.start));

  const byDay = new Map();
  for (const e of upcoming) {
    const k = dayKey(e.start);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(e);
  }

  const out = [];
  for (const [key, list] of byDay) {
    const [y, mo, d] = key.split('-').map(Number);
    const dow = new Date(y, mo - 1, d).getDay();
    out.push(`  <h3 class="mpgcal-lday">${LONG[dow]}, ${MON[mo - 1]} ${d}</h3>`);
    out.push('  <ul class="mpgcal-llist">');
    for (const e of list) {
      const when = `${clock(e.start)}${e.end ? `–${clock(e.end)}` : ''}`;
      const name = e.url
        ? `<a href="${esc(e.url)}" rel="noopener">${esc(e.title)}</a>`
        : esc(e.title);
      const lantern = e.cultural
        ? ' <img class="mpgcal-lantern-inline" src="/lantern.png" alt="Mandarin or Chinese cultural event" width="10" height="17">'
        : '';
      out.push(`    <li><strong>${when}</strong> — ${name}${lantern}<span class="mpgcal-lvenue">${esc(e.venue)}</span></li>`);
    }
    out.push('  </ul>');
  }
  return out.join('\n');
}

/* Bay Area cities outside San Francisco that a venue can name, either as its
   own segment ("Linda Playground · Piedmont") or after an address ("180 Woz
   Way, San José"). Also the city/county libraries whose branch is the town. */
const CITIES = new Set([
  'Alameda', 'Albany', 'Atherton', 'Belmont', 'Berkeley', 'Brisbane', 'Burlingame',
  'Castro Valley', 'Colma', 'Cupertino', 'Daly City', 'Dublin', 'East Palo Alto',
  'El Cerrito', 'Emeryville', 'Foster City', 'Fremont', 'Half Moon Bay', 'Hayward',
  'Menlo Park', 'Mill Valley', 'Millbrae', 'Milpitas', 'Mountain View', 'Newark',
  'Oakland', 'Pacifica', 'Palo Alto', 'Piedmont', 'Pleasanton', 'Portola Valley',
  'Redwood City', 'Richmond', 'San Bruno', 'San Carlos', 'San José', 'San Leandro',
  'San Lorenzo', 'San Mateo', 'San Rafael', 'Santa Clara', 'Sausalito',
  'South San Francisco', 'Sunnyvale', 'Union City', 'Walnut Creek', 'Woodside',
]);

/**
 * The city an event is in, for schema.org. Most listings are in San Francisco
 * and don't say so. Returns null for a county library branch whose town we
 * can't tell from its name: leaving the city out beats publishing a wrong one.
 */
export function cityFor(e) {
  const venue = String(e.venue || '');
  if (/San José Public Library/.test(venue)) return 'San José';
  if (/Oakland Public Library/.test(venue)) return 'Oakland';
  if (e.source === 'bibliocommons') {
    const branch = venue.split(' · ')[0].replace(/ (Branch )?Library$/, '');
    return CITIES.has(branch) ? branch : null;
  }
  for (const segment of venue.split(' · ').slice(1)) {
    const last = segment.split(',').pop().trim().replace(/^San Jose$/, 'San José');
    if (CITIES.has(last) && last !== 'Richmond') return last; // "Richmond" is also an SF district
  }
  return 'San Francisco';
}

/** schema.org Event objects — what makes the page eligible for event rich results. */
export function renderJsonLd(events, today, days = 60) {
  const cutoff = new Date(today);
  cutoff.setDate(cutoff.getDate() + days);
  const cutoffKey = cutoff.toISOString().slice(0, 10);
  const todayKey = today.toISOString().slice(0, 10);

  const items = events
    .filter((e) => dayKey(e.start) >= todayKey && dayKey(e.start) <= cutoffKey)
    .map((e) => {
      const city = cityFor(e);
      const o = {
        '@context': 'https://schema.org',
        '@type': 'Event',
        name: e.title,
        startDate: e.start,
        eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
        eventStatus: 'https://schema.org/EventScheduled',
        location: {
          '@type': 'Place',
          name: e.venue,
          address: { '@type': 'PostalAddress', ...(city && { addressLocality: city }), addressRegion: 'CA', addressCountry: 'US' },
        },
      };
      if (e.end) o.endDate = e.end;
      if (e.url) o.url = e.url;
      // Only playgroups are ours to describe and price. Everything else we
      // merely list — asserting "free" for a venue we don't run would be a
      // claim we can't stand behind, and swim sessions charge admission.
      if (e.kind === 'playgroup') {
        o.organizer = { '@type': 'Organization', name: 'Mandarin Playgroup', url: 'https://mandarinplaygroup.com/' };
        o.isAccessibleForFree = true;
        o.offers = {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
          availability: 'https://schema.org/InStock',
          url: e.url,
          validFrom: new Date(today).toISOString(),
        };
        o.description = e.parentsOnly
          ? `A night out for Mandarin Playgroup parents. ${e.blurb || ''}`.trim()
          : `A free, parent-led Mandarin playdate at a ${city} playground. Kids hear and speak Mandarin with other children. No Mandarin fluency required.`;
      }
      return o;
    });

  // Emit the whole <script> element. The JSONLD markers must sit OUTSIDE the
  // script tag: an HTML comment inside application/ld+json makes the block
  // invalid JSON, and Google then ignores every event in it. Escaping "<"
  // keeps a stray "</script>" in an event title from ending the tag early.
  const json = JSON.stringify(items, null, 2).replace(/</g, '\\u003c');
  return `<script type="application/ld+json">\n${json}\n</script>`;
}

/**
 * Replace the contents between <!-- NAME:START --> and <!-- NAME:END -->.
 *
 * Uses slices, not String.replace with a replacement string: there, "$1" is a
 * capture-group reference, so an event priced "$10" or "$15" pasted a marker
 * into the page and spilled JSON-LD as visible text (Dec 2026). Runs from the
 * first START to the last END so a page with stray markers repairs itself.
 */
export function injectBetween(html, name, replacement) {
  const startTag = `<!-- ${name}:START -->`;
  const endTag = `<!-- ${name}:END -->`;
  const start = html.indexOf(startTag);
  const end = html.lastIndexOf(endTag);
  if (start === -1 || end < start) throw new Error(`Marker ${name}:START/END not found`);
  return `${html.slice(0, start + startTag.length)}\n${replacement}\n${html.slice(end)}`;
}
