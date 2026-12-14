/**
 * publish-events.test.js — proves the Melbourne time-zone helpers in
 * script-publish/publish.js that publishEvents_() uses for the Events page.
 *
 * Like publish-commit.test.js this is not jsdom: it extracts the real functions from
 * publish.js and runs them against a stand-in for Utilities.formatDate, built on Node's
 * own tz database. Apps Script's real formatDate is not exercised here.
 *
 * The bug it pins down (#71): every meeting was labelled "AEST", including the half of
 * the year Melbourne is on AEDT (UTC+11). It also drives publishEvents_() end to end
 * against a mocked Meetings sheet to check the per-meeting Event JSON-LD (#72).
 *
 * Set EVENTS_MD_OUT=path to also write the generated events.md there, e.g. to feed
 * `mkdocs build` and check the <script> block survives.
 */
'use strict';

process.env.TZ = 'Australia/Melbourne'; // match appsscript.json, so sheet dates parse as they do live

const fs = require('fs');
const path = require('path');
const A = require('./assert');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'script-publish', 'publish.js'), 'utf8');

// The version the deployed pipeline stamps into events.md. Read out of the source rather
// than hardcoded, so this suite tests whatever is actually declared.
const CODE_VERSION = (SRC.match(/var PUBLISH_CODE_VERSION\s*=\s*'([^']*)'/) || [])[1];
const STAMP = '<!-- goto-publish-pipeline code-version: ' + CODE_VERSION + ' -->';

function extract(name) {
  const i = SRC.indexOf(`function ${name}(`);
  if (i < 0) throw new Error(`cannot find ${name} in publish.js`);
  const end = SRC.indexOf('\n}', i);
  return SRC.slice(i, end + 2);
}

// ── GAS stand-in: just the patterns publishEvents_ and its helpers use ───────
function formatDate(d, tz, pattern) {
  if (pattern === 'yyyy-MM-dd') {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  }
  if (pattern === 'EEEE d MMMM yyyy') {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-AU', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
      .formatToParts(d).map((x) => [x.type, x.value]));
    return `${p.weekday} ${p.day} ${p.month} ${p.year}`;
  }
  if (pattern === 'XXX') {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' })
      .formatToParts(d).find((p) => p.type === 'timeZoneName').value; // e.g. "GMT+11:00"
    return name === 'GMT' ? 'Z' : name.replace('GMT', '');
  }
  throw new Error('stub does not support pattern ' + pattern);
}

function buildApi(fmt) {
  const src = [
    extract('melbourneOffset_'),
    extract('melbourneZoneLabel_'),
    extract('parseMeetingDate_'),
    extract('ebPlace_'),
    'return { melbourneOffset_: melbourneOffset_, melbourneZoneLabel_: melbourneZoneLabel_, parseMeetingDate_: parseMeetingDate_, ebPlace_: ebPlace_ };',
  ].join('\n');
  return new Function('Utilities', src)({ formatDate: fmt });
}

const api = buildApi(formatDate);
const day = (s) => api.parseMeetingDate_(s); // DD/MM/YYYY, as the Meetings sheet holds it

A.section('zone label follows daylight saving');
A.eq(api.melbourneZoneLabel_(day('10/11/2026')), 'AEDT', 'Tue 10 Nov 2026 is AEDT (was wrongly "AEST")');
A.eq(api.melbourneZoneLabel_(day('9/6/2026')), 'AEST', 'Tue 9 Jun 2026 is AEST');
A.eq(api.melbourneOffset_(day('10/11/2026')), '+11:00', 'AEDT offset is +11:00');
A.eq(api.melbourneOffset_(day('9/6/2026')), '+10:00', 'AEST offset is +10:00');

A.section('either side of DST starting, Sun 4 Oct 2026');
A.eq(api.melbourneZoneLabel_(day('29/9/2026')), 'AEST', 'Tue 29 Sep 2026 is AEST');
A.eq(api.melbourneZoneLabel_(day('3/10/2026')), 'AEST', 'Sat 3 Oct 2026 is AEST');
A.eq(api.melbourneZoneLabel_(day('4/10/2026')), 'AEDT', 'Sun 4 Oct 2026 at meeting time is AEDT (midnight was still AEST)');
A.eq(api.melbourneZoneLabel_(day('6/10/2026')), 'AEDT', 'Tue 6 Oct 2026 is AEDT');
A.eq(formatDate(day('4/10/2026'), 'Australia/Melbourne', 'XXX'), '+10:00', '(control: probing at midnight would have said +10:00)');

A.section('either side of DST ending, Sun 4 Apr 2027');
A.eq(api.melbourneZoneLabel_(day('30/3/2027')), 'AEDT', 'Tue 30 Mar 2027 is AEDT');
A.eq(api.melbourneZoneLabel_(day('3/4/2027')), 'AEDT', 'Sat 3 Apr 2027 is AEDT');
A.eq(api.melbourneZoneLabel_(day('4/4/2027')), 'AEST', 'Sun 4 Apr 2027 at meeting time is AEST (midnight was still AEDT)');
A.eq(api.melbourneZoneLabel_(day('6/4/2027')), 'AEST', 'Tue 6 Apr 2027 is AEST');
A.eq(formatDate(day('4/4/2027'), 'Australia/Melbourne', 'XXX'), '+11:00', '(control: probing at midnight would have said +11:00)');

A.section('an unexpected offset falls back rather than guessing');
const odd = buildApi((d, tz, p) => (p === 'XXX' ? 'Z' : formatDate(d, tz, p)));
A.eq(odd.melbourneZoneLabel_(day('10/11/2026')), 'Melbourne time', 'offset "Z" gives "Melbourne time"');

// ── publishEvents_ end to end (#72) ──────────────────────────────────────────
// "Today" is pinned so the fixture dates stay upcoming whenever this runs.
class FixedDate extends Date {
  constructor(...a) { if (a.length) super(...a); else super('2026-10-16T09:00:00+11:00'); }
}

const EB = 'https://www.eventbrite.com.au/e/example-tickets-1';

// Stands in for the Eventbrite API, keyed as eventbriteByDate_ keys it. Shapes follow the
// Address basic type in Eventbrite's API Blueprint (address_1/city/region/postal_code).
const EB_FEED = {
  '2026-11-10': {
    url: EB, name: 'November dinner',
    published: '2026-09-01T04:00:00Z',
    venue: { name: 'Mail Exchange Hotel', address: {
      address_1: '688 Bourke Street', city: 'Melbourne', region: 'VIC',
      postal_code: '3000', country: 'AU' } },
    online: false,
  },
  '2027-06-09': {
    url: EB, name: 'Winter special (online)',
    published: '2027-04-02T06:30:00Z',
    venue: null, online: true,
  },
  // 2026-10-27 is deliberately absent: a meeting Eventbrite has not listed yet.
};

function buildPublish(rows, feed) {
  const out = { md: null };
  const headers = ['Date', 'Type', 'Eventbrite URL', 'Manual Eventbrite URL', 'Easy-Speak Thread ID'];
  const grid = [headers].concat(rows);
  const sheet = {
    getLastRow: () => grid.length,
    getLastColumn: () => headers.length,
    getRange: (r, c, nr, nc) => ({ getValues: () => grid.slice(r - 1, r - 1 + nr).map((row) => row.slice(c - 1, c - 1 + nc)) }),
  };
  const ctx = {
    Date: FixedDate,
    MEETING_TYPE_WORDING: WORDING,
    console: { log() {} },
    Utilities: { formatDate },
    SpreadsheetApp: { openById: () => ({ getSheetByName: () => sheet }) },
    getMeetingsSsId_: () => 'ss',
    eventbriteByDate_: () => (feed === undefined ? EB_FEED : feed),
    EVENTBRITE_ORG_URL: 'https://www.eventbrite.com.au/o/goto-toastmasters-111570638511',
    FALLBACK_VENUE: FALLBACK,
    MEETINGS_TAB: 'Meetings',
    PUBLISH_CODE_VERSION: CODE_VERSION,
    commitToGitHub_: (p, md) => { out.md = md; return 'https://github.com/x/y/commit/abc'; },
  };
  const src = [
    extract('melbourneOffset_'),
    extract('melbourneZoneLabel_'),
    extract('meetingWording_'),
    extract('ebPlace_'),
    extract('eventsJsonLd_'),
    extract('parseMeetingDate_'),
    extract('publishEvents_'),
    'return publishEvents_;',
  ].join('\n');
  const publishEvents_ = new Function(...Object.keys(ctx), src)(...Object.values(ctx));
  return () => { publishEvents_(); return out.md; };
}

// The real table out of publish.js, so these expectations cannot drift from the wording
// that actually ships.
const WORDING = new Function('return ' + (SRC.match(/var MEETING_TYPE_WORDING = (\{[\s\S]*?\n\};)/) || [])[1])();

// Read out of publish.js, so the fallback the test asserts is the one that ships.
const FALLBACK = new Function('return ' + (SRC.match(/var FALLBACK_VENUE = (\{[\s\S]*?\n\};)/) || [])[1])();
const md = buildPublish([
  ['1/9/2026',   'Regular', '', '', ''],           // past: dropped
  ['27/10/2026', 'Contest', '', '', '636317'],
  ['10/11/2026', 'Regular', EB, '', '636318'],
  ['9/6/2027',   'Special </script><b>', '', '', ''], // AEST, plus a hostile label
])();

A.section('label lines carry the right zone');
A.ok(md.includes('**Tuesday 27 October 2026** &nbsp;·&nbsp; 5:30 PM AEDT &nbsp;·&nbsp; Melbourne CBD'), 'Oct meeting says AEDT');
A.ok(md.includes('**Wednesday 9 June 2027** &nbsp;·&nbsp; 5:30 PM AEST &nbsp;·&nbsp; Melbourne CBD'), 'Jun meeting says AEST');

A.section('one Event per upcoming meeting');
const m = md.match(/<script type="application\/ld\+json">\n([\s\S]*?)\n<\/script>/);
A.ok(m, 'events.md carries a JSON-LD block');
const fromBlock = md.slice(md.indexOf('<script type="application/ld+json">'));
A.eq((fromBlock.match(/<\/script>/g) || []).length, 1, 'a "</script>" in a sheet value cannot close the block early');
const ld = JSON.parse(m[1]);
const evs = ld['@graph'];
A.eq(ld['@context'], 'https://schema.org', '@context set once');
A.eq(evs.length, 3, 'three upcoming meetings, the past one dropped');
A.eq(evs.map((e) => e.startDate), ['2026-10-27T17:30:00+11:00', '2026-11-10T17:30:00+11:00', '2027-06-09T17:30:00+10:00'], 'startDate is 5:30 PM with that date\'s offset');
A.eq(evs.map((e) => e.endDate), ['2026-10-27T21:30:00+11:00', '2026-11-10T21:30:00+11:00', '2027-06-09T21:30:00+10:00'], 'endDate is 9:30 PM with that date\'s offset');
A.eq(evs.map((e) => e.name), [
  'Contest',                             // unrecognised code: used verbatim, not hidden
  'Monthly GOTO Toastmasters Meeting',   // not "Regular"
  'Special </script><b>',                // hostile value is not "Special", so it falls through intact
], 'the Type code becomes a title a search result can show');
A.eq(WORDING.regular.name, 'Monthly GOTO Toastmasters Meeting', 'Regular is spelled out');
A.eq(WORDING.special.name, 'Special Event', 'Special is spelled out');
A.ok(md.includes('## [Monthly GOTO Toastmasters Meeting](' + EB + ')'),
     'the page heading uses the same wording as the JSON-LD');
A.ok(!/^## Regular$/m.test(md), 'and no heading is left saying just "Regular"');

A.section('the fields Google asks for are present');
A.eq(evs[1].description, WORDING.regular.description, 'a Regular meeting describes the monthly dinner');
A.ok(/online or at a different venue/.test(WORDING.special.description), 'a Special event says the venue varies');
A.ok(evs.every((e) => e.description && e.description.length > 30), 'every event carries a description');
A.eq(evs[0].performer, { '@id': 'https://gototoastmasters.com.au/#organization' }, 'performer is the club');
A.ok(evs.every((e) => e.offers.availability === 'https://schema.org/InStock'), 'every offer states availability');
A.eq(evs[0].eventStatus, 'https://schema.org/EventScheduled', 'scheduled');
A.section('the venue comes from Eventbrite, and falls back when it has to');
// 27 Oct is not in the feed — not listed yet — so it gets the usual dinner venue.
A.eq(evs[0].location, FALLBACK, 'no listing: the usual venue, with a full postal address');
A.eq(evs[0].eventAttendanceMode, 'https://schema.org/OfflineEventAttendanceMode', 'and offline');
// 10 Nov is listed, at the same place, but the address is Eventbrite's not ours.
A.eq(evs[1].location.name, 'Mail Exchange Hotel', 'a listed meeting uses Eventbrite\'s venue');
A.eq(evs[1].location.address, {
  '@type': 'PostalAddress',
  streetAddress: '688 Bourke Street',
  addressLocality: 'Melbourne',
  addressRegion: 'VIC',
  postalCode: '3000',
  addressCountry: 'AU',
}, 'Eventbrite\'s address_1/city/region/postal_code become a PostalAddress');

A.section('an online event is not held at the dinner venue');
A.eq(evs[2].location, { '@type': 'VirtualLocation', url: EB },
     'online: a VirtualLocation pointing at the booking page, not Mail Exchange Hotel');
A.eq(evs[2].eventAttendanceMode, 'https://schema.org/OnlineEventAttendanceMode', 'and online');

A.section('validFrom is Eventbrite\'s publish date, or absent');
A.eq(evs[1].offers.validFrom, '2026-09-01T04:00:00Z', 'the listed meeting carries when it went on sale');
A.eq(evs[2].offers.validFrom, '2027-04-02T06:30:00Z', 'so does the online one');
A.ok(!('validFrom' in evs[0].offers), 'an unlisted meeting omits it rather than inventing one');
A.ok(/goto-toastmasters-banner\.png$/.test(evs[0].image), 'image is the club\'s own banner');
A.eq(evs[0].offers.price + ' ' + evs[0].offers.priceCurrency, '55 AUD', 'standard guest fee');
A.eq(evs[1].offers.url, EB, 'offer url is the row\'s Eventbrite link');
A.eq(evs[0].offers.url, 'https://www.eventbrite.com.au/o/goto-toastmasters-111570638511', 'no link: falls back to the organiser page');
A.eq(evs[0].organizer, { '@id': 'https://gototoastmasters.com.au/#organization' }, 'organizer references the site Organization');

A.section('a venue Eventbrite cannot describe does not become a half-built address');
A.eq(api.ebPlace_(null), null, 'no venue at all');
A.eq(api.ebPlace_({ name: 'Somewhere' }), null, 'a venue with no address block');
A.eq(api.ebPlace_({ name: 'X', address: { city: 'Melbourne' } }), null, 'a city but no street');
A.eq(api.ebPlace_({ name: 'X', address: { address_1: '1 Spring St' } }), null, 'a street but no city');
A.eq(api.ebPlace_({ name: 'Rooftop', address: { address_1: '1 Spring St', address_2: 'Level 3', city: 'Melbourne' } }), {
  '@type': 'Place',
  name: 'Rooftop',
  address: {
    '@type': 'PostalAddress',
    streetAddress: '1 Spring St, Level 3',
    addressLocality: 'Melbourne',
    addressRegion: 'VIC',
    postalCode: '',
    addressCountry: 'AU',
  },
}, 'address_2 joins the street line; region and country default to the club\'s own');

A.section('Eventbrite unreachable: the page still publishes, unchanged');
const noFeed = buildPublish([['10/11/2026', 'Regular', '', '', '']], null)();
const noFeedLd = JSON.parse(noFeed.match(/<script type="application\/ld\+json">\n([\s\S]*?)\n<\/script>/)[1]);
A.eq(noFeedLd['@graph'][0].location, FALLBACK, 'no feed: every meeting uses the usual venue');
A.ok(!('validFrom' in noFeedLd['@graph'][0].offers), 'and no validFrom is invented');
A.eq(noFeedLd['@graph'][0].offers.url, 'https://www.eventbrite.com.au/o/goto-toastmasters-111570638511',
     'the organiser page is the last resort for a booking link');

A.section('no upcoming meetings, no block');
const empty = buildPublish([['1/9/2026', 'Regular', '', '', '']])();
A.ok(empty.includes('No upcoming events scheduled'), 'empty page still says so');
A.ok(!empty.includes('application/ld+json'), 'and carries no JSON-LD');

A.section('a malformed sheet cell yields no date');
A.eq(api.parseMeetingDate_(''),            null, 'empty cell');
A.eq(api.parseMeetingDate_('   '),         null, 'whitespace only');
A.eq(api.parseMeetingDate_(null),          null, 'null');
A.eq(api.parseMeetingDate_(undefined),     null, 'undefined');
A.eq(api.parseMeetingDate_('not a date'),  null, 'free text');
A.eq(api.parseMeetingDate_(new Date('x')), null, 'an Invalid Date object');

// JS rolls impossible dates forward instead of rejecting them, so 31/02 used to come back
// as 3 March and publish a meeting on a day nobody scheduled. The Events page is what
// members plan around, so a typo must drop the row rather than quietly relocate it.
A.section('an impossible date is rejected, not rolled forward');
A.eq(api.parseMeetingDate_('31/02/2026'), null, '31 February');
A.eq(api.parseMeetingDate_('29/02/2027'), null, '29 February in a non-leap year');
A.eq(api.parseMeetingDate_('32/13/2026'), null, 'day 32 of month 13');
A.eq(api.parseMeetingDate_('00/01/2026'), null, 'day zero');
A.ok(api.parseMeetingDate_('29/02/2028') instanceof Date, '29 February in a leap year is still fine');
A.eq(api.parseMeetingDate_('10/11/2026').toDateString(), 'Tue Nov 10 2026', 'DD/MM/YYYY still reads as day-first');

A.section('bad rows are dropped end to end, and do not throw');
const mixed = buildPublish([
  ['',           'Regular', '', '', ''],   // empty date
  ['not a date', 'Regular', '', '', ''],   // unparseable
  ['31/02/2027', 'Regular', '', '', ''],   // impossible — must not appear as 3 March
  ['27/10/2026', 'Contest', '', '', ''],   // the only good upcoming row
])();
const mixedLd = mixed.match(/<script type="application\/ld\+json">\n([\s\S]*?)\n<\/script>/);
A.eq(JSON.parse(mixedLd[1])['@graph'].length, 1, 'only the one valid meeting is published');
A.ok(!mixed.includes('March 2027'), 'the impossible date did not reappear as a real one');

// ── the code-version stamp, which is the staleness check's only input ────────
// publish-staleness.yml reads this line out of the committed events.md and compares it
// with the constant declared on main. If the format changes here and the workflow's
// pattern does not, the check goes quietly green for ever — which is why
// .github/test-publish-staleness.sh drives the real workflow against this real output
// instead of against a handwritten fixture.
A.section('events.md stamps the code version that generated it');
A.ok(CODE_VERSION, 'publish.js declares PUBLISH_CODE_VERSION');
A.ok(md.includes(STAMP), 'the stamp carries the declared version');
A.eq(md.trimEnd().split('\n').pop(), STAMP, 'and is the last line, below the JSON-LD');
A.eq((md.match(/code-version:/g) || []).length, 1, 'stamped once for the page, not once per meeting');
A.ok(empty.includes(STAMP), 'a page with no upcoming meetings is stamped too — that run deployed as well');

if (process.env.EVENTS_MD_OUT) fs.writeFileSync(process.env.EVENTS_MD_OUT, md);

process.exit(A.summary() ? 0 : 1);
