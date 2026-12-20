/**
 * Renders the homepage's "More for families this week" strip: a short teaser
 * of what's on /calendar, so visitors who came for playdates discover it.
 *
 * Picks a few upcoming non-playgroup events, Mandarin/Chinese cultural ones
 * first, then one per kind (library, music, swim, family...) so the strip
 * doesn't show four storytimes in a row. Each row deep-links to the event on
 * /calendar (?event=<id>) rather than off-site, so the click lands on the
 * calendar itself.
 */

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function parts(iso) {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  return { y: +m[1], mo: +m[2], d: +m[3], hh: +m[4], mm: +m[5] };
}

function clock(iso) {
  const { hh, mm } = parts(iso);
  const ap = hh >= 12 ? 'PM' : 'AM';
  const h = hh % 12 === 0 ? 12 : hh % 12;
  return mm ? `${h}:${String(mm).padStart(2, '0')} ${ap}` : `${h} ${ap}`;
}

// Site rule: pinyin + English only, no Chinese characters. Some source titles
// carry them (e.g. "Bilingual in English/粵語課程 (Cantonese)"), so drop them here.
export function cleanTitle(t) {
  return String(t)
    .replace(/[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]+/g, '')
    .replace(/\/\s*\(/g, ' (')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Choose up to `max` events from the next `days` days. Exported for tests. */
export function pickFamilyWeek(events, now, { max = 4, days = 7 } = {}) {
  const until = new Date(now.getTime() + days * 86400000);
  const seen = new Set();
  const pool = events
    .filter((e) => e.kind !== 'playgroup' && e.start)
    .filter((e) => { const t = new Date(e.start); return t >= now && t <= until; })
    .sort((a, b) => a.start.localeCompare(b.start))
    .filter((e) => { const k = e.title.trim().toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });

  const picked = [];
  const take = (e) => { if (picked.length < max && !picked.includes(e)) picked.push(e); };

  // 1. Up to two Mandarin / Chinese cultural events — the reason people are here.
  pool.filter((e) => e.cultural === 'mandarin').slice(0, 2).forEach(take);

  // 2. Then the soonest event of each kind not yet shown, for variety.
  const kindsShown = new Set(picked.map((e) => e.kind));
  for (const e of pool) {
    if (!kindsShown.has(e.kind)) { take(e); kindsShown.add(e.kind); }
  }

  // 3. Fill any remaining slots with whatever is soonest.
  pool.forEach(take);

  return picked.sort((a, b) => a.start.localeCompare(b.start));
}

export function renderFamilyWeek(events, now, opts) {
  const rows = pickFamilyWeek(events, now, opts).map((e) => {
    const { y, mo, d } = parts(e.start);
    const dow = DOW[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
    const venue = cleanTitle(e.venue.split(' · ')[0]);
    const lantern = e.cultural === 'mandarin'
      ? '<img class="fw-lantern" src="/lantern.png" alt="Mandarin or Chinese cultural event" width="10" height="17"> '
      : '';
    return `<li><a class="fw-row" href="/calendar?event=${encodeURIComponent(e.id)}" data-cal-placement="family_week_event" data-start="${esc(e.start)}">
  <span class="fw-date"><span class="fw-dow">${dow}</span> ${MON[mo - 1]} ${d}</span>
  <span class="fw-main"><span class="fw-title">${lantern}${esc(cleanTitle(e.title))}</span><span class="fw-meta">${clock(e.start)} · ${esc(venue)}</span></span>
</a></li>`;
  });
  return `<ul class="fw-list">\n${rows.join('\n')}\n</ul>`;
}
