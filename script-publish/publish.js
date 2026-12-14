// ============================================================
// GOTO Toastmasters — Google Docs → Markdown → GitHub Publish Pipeline
//
// Standalone Apps Script project. One-time setup:
//   1. clasp create --type standalone --title "GOTO Publish Pipeline"
//   2. Set Script Properties (Project Settings → Script Properties):
//        GITHUB_APP_ID          — the committee GitHub App's numeric App ID
//        GITHUB_APP_INSTALL_ID  — the App's installation ID
//        GITHUB_APP_PRIVATE_KEY — PKCS#8 private key, base64-encoded to one line
//        GITHUB_OWNER  — e.g. "GOTOToastmasters"
//        GITHUB_REPO   — e.g. "gototoastmasters"
//        GITHUB_BRANCH — e.g. "main"  (defaults to "main" if omitted)
//      (Auth is a GitHub App — see getInstallationToken_() at the foot of this
//       file. The old GITHUB_TOKEN PAT is revoked; do not re-add it.)
//   3. Add the Role Guide Doc ID (and others) to PUBLISH_ALLOWLIST below.
//   4. Run createDailyTrigger() once to start the scheduled poll.
//
// Safe to re-run publishAll() manually at any time.
// ============================================================

// ── Allowlist: Doc ID → repo path ─────────────────────────────────────────────
// Only Docs explicitly listed here can ever be published.
// This is the security guardrail: sensitive Docs (handover runbooks, etc.)
// are never listed and therefore can never reach the public site.
// Adding a Doc here is a deliberate, code-reviewed act.

var PUBLISH_ALLOWLIST = {
  // Role Guide → Meeting Roles page
  '1c-_XD32gXbSiElJUc99GAyZUq_Ywq02uBAjTXTTW3e0': 'docs/roles.md',
  // Club Offering → The Pitch page
  '11odd_FP2wLXZOGLoNw1y8upnEfUBXVrq3JNnOenZSJ4':  'docs/pitch.md',
  // Toastmaster Checklist (static content; interactivity added in Phase D)
  '1X7Z86L2b7jwmTZ2YC59FZY6sGESKVyZIoobmAFj_ceI': 'docs/checklist.md',
  // Committee Role Expectations → Committee Roles page
  '1UAgKxeTZIC6ObXLkzT7e58qSW0jrKW_mQksQRzVIf-Q': 'docs/committee-roles.md',
};

// Committee notification email (receives a summary on every publish run that
// produces changes — the audit safeguard per ADR 0002).
var NOTIFY_EMAIL = 'goto.toastmasters.committee@gmail.com';

// How long the pipeline may run without saying anything at all before it sends a
// "still here" note.
//
// Why this exists: notifications are sent only when a run publishes something or hits an
// error. That is the right default — nobody wants a daily "nothing happened" email, and an
// inbox that gets one grows a filter rule, after which the email that DOES carry an error
// is filtered along with it. But it leaves a healthy pipeline completely silent, and
// silence is also what a dead pipeline produces.
//
// That ambiguity is not hypothetical here. Notifications stopped after 2026-08-15 and were
// reported as a fault; they had simply gone quiet because nothing was changing and nothing
// was failing. Meanwhile the site itself had not deployed for a month, and the absence of
// these emails was the only thing that might have hinted at it.
//
// So: email on news as before, plus at most one heartbeat per period when there is no news.
// A busy pipeline sends nothing extra. A quiet one sends twelve a year.
//
// This does NOT make a human responsible for noticing a missing email — that is a job for
// the scheduled staleness check (see the site deploy monitoring issue), which watches from
// outside Apps Script and so survives the migrations that orphan triggers. This is the
// cheap half: it makes the pipeline's own liveness observable at all.
var QUIET_HEARTBEAT_DAYS = 30;
var LAST_NOTIFY_PROP     = 'LAST_NOTIFY_MS';

// ── Code version: the stamp that makes a stale deploy visible ─────────────────
// Written into the foot of docs/events.md on every publish, as an HTML comment. Nothing
// on the site reads it. `.github/workflows/publish-staleness.yml` does.
//
// The problem it solves: `clasp push` is a manual step, and nothing about merging a pull
// request makes it happen. The code in this repo and the code actually running in Apps
// Script can therefore drift apart indefinitely, and every monitor we have stays green
// while they do — the pipeline runs, commits and reports success, just from the old
// source. Not hypothetical: on 2026-12-09 the deployed script was found to be two months
// behind main, so four merged commits (the per-meeting Event JSON-LD among them) had never
// reached the site at all.
//
// Apps Script cannot tell you which version of itself is running, and reading a project's
// source from outside needs the Apps Script API and a standing OAuth credential — the
// opposite direction to the PAT this pipeline deliberately gave up. So the pipeline
// publishes its version instead: whatever is deployed stamps the value it was pushed with,
// and a check outside Apps Script compares that stamp against this constant on main. Equal
// means what is running is what was reviewed. Unequal means someone merged and did not
// push.
//
// The value is a content hash of the files clasp pushes, not a number anyone picks, and
// tests/publish-version.test.js fails until it matches. That is deliberate. A version
// someone has to remember to bump is a version that silently stops being bumped, and not
// relying on remembering is the entire point. When the test fails it prints the value to
// paste in here.
var PUBLISH_CODE_VERSION = '53acb6de72e2';

// ── Entry points ──────────────────────────────────────────────────────────────

/**
 * Main publish loop — run daily via time trigger or manually.
 * Checks each allowlisted Doc for changes since last publish; only re-publishes
 * if the Doc has been modified since the last successful publish.
 */
// ── Spreadsheet config (for Events / Meetings tab) ────────────────────────────
// The spreadsheet holding the Meetings tab. Set via Script Properties so the
// owner can repoint it (e.g. to the prod sheet) without a code change:
//   Project Settings → Script Properties → MEETINGS_SS_ID = <sheet id>
// The account the daily trigger runs as must have read access to that sheet.
var MEETINGS_TAB = 'Meetings';

// The Meetings tab's Type column is a short code the rest of the system keys off, so it
// stays as it is. These are the words that code means, for the Events page heading and the
// Event JSON-LD name — "Regular" is no use as a search result's title.
//
// A type that is not listed here is used verbatim, so a new code shows up on the page
// rather than disappearing behind a generic label.
var MEETING_TYPE_WORDING = {
  'regular': {
    name: 'Monthly GOTO Toastmasters Meeting',
    description: 'Our monthly dinner meeting in the Melbourne CBD: dinner together and a ' +
                 'full Toastmasters programme of prepared speeches, table topics and ' +
                 'evaluations. Guests are welcome.'
  },
  'special': {
    name: 'Special Event',
    description: 'A special event outside the monthly dinner meeting. These are often held ' +
                 'online or at a different venue — check the booking link for the location.'
  }
};

/** The wording for a Type cell, or a sensible stand-in when the code is unrecognised. */
function meetingWording_(type) {
  var raw = (type || '').trim();
  var hit = MEETING_TYPE_WORDING[raw.toLowerCase()];
  if (hit) return hit;
  return {
    name: raw || 'GOTO Toastmasters Meeting',
    description: 'A GOTO Toastmasters event in the Melbourne CBD. Guests are welcome.'
  };
}

function getMeetingsSsId_() {
  var id = PropertiesService.getScriptProperties().getProperty('MEETINGS_SS_ID');
  if (!id) {
    throw new Error('MEETINGS_SS_ID not set in Script Properties. ' +
      'Add it under Project Settings → Script Properties.');
  }
  return id;
}

function publishAll() {
  console.log('=== publishAll starting ===');
  var props   = PropertiesService.getScriptProperties();
  var changed = 0;
  var errors  = [];

  var docIds = Object.keys(PUBLISH_ALLOWLIST);
  if (docIds.length === 0) {
    console.log('Allowlist is empty — nothing to publish. Add Doc IDs to PUBLISH_ALLOWLIST.');
    return;
  }

  docIds.forEach(function(docId) {
    var repoPath = PUBLISH_ALLOWLIST[docId];
    try {
      var file        = DriveApp.getFileById(docId);
      var modifiedKey = 'last_published_' + docId;
      var lastMs      = props.getProperty(modifiedKey);
      var currentMs   = file.getLastUpdated().getTime().toString();

      if (lastMs === currentMs) {
        console.log('  No changes: ' + file.getName());
        return;
      }

      console.log('  Publishing: ' + file.getName() + ' → ' + repoPath);
      var doc      = DocumentApp.openById(docId);
      var markdown = docToMarkdown_(doc);
      var url = commitToGitHub_(repoPath, markdown, 'Auto-publish: ' + doc.getName());
      props.setProperty(modifiedKey, currentMs);
      if (url !== null) {
        changed++;
        console.log('  Done: ' + url);
      } else {
        console.log('  Skipped (content unchanged): ' + repoPath);
      }
    } catch (err) {
      console.log('  ERROR for ' + docId + ': ' + err.message);
      errors.push(docId + ': ' + err.message);
    }
  });

  // Phase C: sync Eventbrite URLs into the Meetings tab, then regenerate events page
  try {
    syncEventbriteUrls_();
  } catch (err) {
    console.log('  Eventbrite sync error: ' + err.message);
    errors.push('Eventbrite sync: ' + err.message);
  }
  try {
    var evChanged = publishEvents_();
    if (evChanged) changed++;
  } catch (err) {
    console.log('  Events page error: ' + err.message);
    errors.push('Events page: ' + err.message);
  }

  console.log('=== publishAll complete. ' + changed + ' published, ' + errors.length + ' error(s) ===');

  if (changed > 0 || errors.length > 0 || heartbeatIsDue_()) {
    notifyCommittee_(changed, errors);
  }
}

/**
 * "Publish now" — force-publishes one Doc from the allowlist, regardless of
 * last-modified time. Call from a custom menu or manually.
 *
 * @param {string} docId  The Google Doc ID to publish.
 */
function publishNow(docId) {
  var repoPath = PUBLISH_ALLOWLIST[docId];
  if (!repoPath) {
    throw new Error('Doc ID not in allowlist — cannot publish: ' + docId);
  }
  var doc      = DocumentApp.openById(docId);
  var markdown = docToMarkdown_(doc);
  var url      = commitToGitHub_(repoPath, markdown, 'Manual publish: ' + doc.getName());
  PropertiesService.getScriptProperties().setProperty(
    'last_published_' + docId,
    DriveApp.getFileById(docId).getLastUpdated().getTime().toString()
  );
  console.log('Published ' + doc.getName() + ' → ' + repoPath);
  console.log('Commit: ' + (url || 'OK'));
}

// ── PROTOTYPE — run this first to validate the converter ─────────────────────
/**
 * Convert the Role Guide Doc and log the Markdown output.
 * Run this in the Apps Script editor to validate converter output before
 * wiring up the full pipeline.
 *
 * Steps:
 *   1. Open the Role Guide Doc in Google Docs.
 *   2. Copy the Doc ID from the URL: docs.google.com/document/d/<THIS_PART>/edit
 *   3. Paste it below and run this function.
 *   4. Check the execution log output against the live roles.md.
 */
function protoConvertRoleGuide() {
  var DOC_ID = '1c-_XD32gXbSiElJUc99GAyZUq_Ywq02uBAjTXTTW3e0';

  console.log('Opening doc...');
  var doc = DocumentApp.openById(DOC_ID);
  console.log('Converting: ' + doc.getName());

  var md = docToMarkdown_(doc);
  console.log('Output length: ' + md.length + ' chars');

  // Log in 3000-char chunks (Apps Script logger truncates long strings)
  for (var i = 0; i < md.length; i += 3000) {
    console.log(md.substring(i, i + 3000));
  }
}

/**
 * Debug helper: log the element types and first 80 chars of text for every
 * top-level child in the Pitch doc body. Run this when content appears missing
 * to identify unexpected element types (text boxes, TOC, extra sections, etc.)
 */
function debugPitchElements() {
  var DOC_ID = '11odd_FP2wLXZOGLoNw1y8upnEfUBXVrq3JNnOenZSJ4';
  var doc    = DocumentApp.openById(DOC_ID);
  var body   = doc.getBody();
  var n      = body.getNumChildren();
  console.log('Total body children: ' + n);
  for (var i = 0; i < n; i++) {
    var child = body.getChild(i);
    var type  = child.getType();
    var preview = '';
    try { preview = child.asText ? child.asText().getText().substring(0, 80)
                                 : child.getText().substring(0, 80); } catch(e) {}
    console.log('[' + i + '] ' + type + ' | ' + preview);
  }
}

// ── Converter: Google Doc body → Markdown ─────────────────────────────────────
/**
 * Convert a Google Docs Document to a Markdown string.
 *
 * Supported elements:
 *   - Headings H1–H6
 *   - Normal paragraphs (with inline bold, italic, bold-italic, strikethrough,
 *     monospace/code, hyperlinks)
 *   - Unordered and ordered lists (with nesting)
 *   - Tables (GitHub-flavoured Markdown pipe tables)
 *   - Horizontal rules
 *   - Table of contents (skipped — MkDocs generates its own)
 *   - Inline images (skipped — no meaningful Markdown equivalent)
 *   - [imageN] placeholder strings stripped
 *
 * @param {GoogleAppsScript.Document.Document} doc
 * @returns {string} Markdown text.
 */
function docToMarkdown_(doc) {
  var body        = doc.getBody();
  var numChildren = body.getNumChildren();
  // Emit the document file name as the top-level H1 title.
  // getBody() does NOT include the document title — only body paragraphs.
  var lines       = ['# ' + doc.getName(), ''];
  var prevBlank   = true;
  var listCounters = {}; // nestingLevel → ordered list counter

  // ── Pass 1: collect H1 headings for the auto-generated inline TOC ─────────
  // The Doc's native TOC element is skipped (it can drift out of sync).
  // We rebuild it from the actual headings so it's always accurate.
  var tocEntries = []; // { text, anchor }
  for (var t = 0; t < numChildren; t++) {
    var el = body.getChild(t);
    if (el.getType() === DocumentApp.ElementType.PARAGRAPH) {
      var p = el.asParagraph();
      if (p.getHeading() === DocumentApp.ParagraphHeading.HEADING1) {
        var headingText = p.getText().trim();
        if (headingText) {
          // Derive the GitHub/MkDocs anchor: lowercase, non-alphanumeric → hyphen,
          // collapse hyphens, strip leading/trailing hyphens.
          var anchor = headingText.toLowerCase()
            .replace(/[^\w\s-]/g, '')   // strip special chars (except hyphens)
            .replace(/[\s_]+/g, '-')    // spaces/underscores → hyphens
            .replace(/-+/g, '-')        // collapse multiple hyphens
            .replace(/^-+|-+$/g, '');   // trim leading/trailing hyphens
          tocEntries.push({ text: headingText, anchor: anchor });
        }
      }
    }
  }

  for (var i = 0; i < numChildren; i++) {
    var child = body.getChild(i);
    var type  = child.getType();

    // ── LIST_ITEM elements (Google Docs native list type) ──────────────────
    if (type === DocumentApp.ElementType.LIST_ITEM) {
      var li         = child.asListItem();
      var nestLevel  = li.getNestingLevel(); // 0-based
      var glyphType  = li.getGlyphType();
      var isOrdered  = (
        glyphType === DocumentApp.GlyphType.NUMBER        ||
        glyphType === DocumentApp.GlyphType.LATIN_UPPER   ||
        glyphType === DocumentApp.GlyphType.LATIN_LOWER   ||
        glyphType === DocumentApp.GlyphType.ROMAN_UPPER   ||
        glyphType === DocumentApp.GlyphType.ROMAN_LOWER
      );
      var indent     = repeatStr('  ', nestLevel);
      var inlineText = paraInlineToMd_(li);

      // Python-Markdown (used by MkDocs) requires a blank line before a list
      // when it follows a paragraph. Insert one at the start of each list block
      // (i.e. when the previous output line was not already blank).
      if (!prevBlank && nestLevel === 0) { lines.push(''); }

      if (isOrdered) {
        Object.keys(listCounters).forEach(function(k) {
          if (parseInt(k, 10) > nestLevel) delete listCounters[k];
        });
        listCounters[nestLevel] = (listCounters[nestLevel] || 0) + 1;
        lines.push(indent + listCounters[nestLevel] + '. ' + inlineText);
      } else {
        lines.push(indent + '- ' + inlineText);
      }
      prevBlank = false;
      continue;
    }

    if (type === DocumentApp.ElementType.PARAGRAPH) {
      var para    = child.asParagraph();
      var heading = para.getHeading();

      // ── List items (PARAGRAPH subtype with a list ID) ─────────────────────
      // Some older Google Docs represent list items as PARAGRAPH elements with
      // a listId rather than as LIST_ITEM elements. Handle both.
      var listId = null;
      try { listId = para.getListId(); } catch (e) {}

      if (listId) {
        var nestLevel  = para.getNestingLevel(); // 0-based
        var glyphType  = para.getGlyphType();
        var isOrdered  = (
          glyphType === DocumentApp.GlyphType.NUMBER        ||
          glyphType === DocumentApp.GlyphType.LATIN_UPPER   ||
          glyphType === DocumentApp.GlyphType.LATIN_LOWER   ||
          glyphType === DocumentApp.GlyphType.ROMAN_UPPER   ||
          glyphType === DocumentApp.GlyphType.ROMAN_LOWER
        );
        var indent     = repeatStr('  ', nestLevel);
        var inlineText = paraInlineToMd_(para);

        if (!prevBlank && nestLevel === 0) { lines.push(''); }

        if (isOrdered) {
          Object.keys(listCounters).forEach(function(k) {
            if (parseInt(k, 10) > nestLevel) delete listCounters[k];
          });
          listCounters[nestLevel] = (listCounters[nestLevel] || 0) + 1;
          lines.push(indent + listCounters[nestLevel] + '. ' + inlineText);
        } else {
          lines.push(indent + '- ' + inlineText);
        }
        prevBlank = false;
        continue;
      }

      // Leaving a list — reset ordered counters
      listCounters = {};

      // ── Skip TITLE / SUBTITLE body paragraphs ─────────────
      // The document title is already emitted from doc.getName() at the top.
      // TITLE/SUBTITLE styled body paragraphs are decorative and would produce
      // a duplicate heading (or stray plain text if they match the file name).
      var H_ = DocumentApp.ParagraphHeading;
      if (heading === H_.TITLE || heading === H_.SUBTITLE) {
        if (!prevBlank) { lines.push(''); prevBlank = true; }
        continue;
      }

      // ── Headings ──────────────────────────────────────────
      var hashes = headingPrefix_(heading);
      var inlineText = paraInlineToMd_(para);

      if (!inlineText.trim()) {
        // Empty paragraph = blank separator line
        if (!prevBlank) { lines.push(''); prevBlank = true; }
        continue;
      }

      if (hashes) {
        // Blank styled paragraph (e.g. empty H2 used as spacer) → blank line only
        if (!inlineText.trim()) {
          if (!prevBlank) { lines.push(''); prevBlank = true; }
          continue;
        }
        // Before the first H1, inject the auto-generated TOC
        if (hashes === '# ' && tocEntries.length > 0) {
          // Check we haven't already emitted the TOC
          var tocAlreadyEmitted = lines.some(function(l) { return l.indexOf('<!-- toc -->') >= 0; });
          if (!tocAlreadyEmitted) {
            if (!prevBlank) lines.push('');
            lines.push('<!-- toc -->');
            tocEntries.forEach(function(entry) {
              lines.push('- [' + entry.text + '](#' + entry.anchor + ')');
            });
            lines.push('<!-- /toc -->');
            lines.push('');
            prevBlank = true;
          }
        }
        // Ensure a blank line before headings (except at start of document)
        if (lines.length > 0 && !prevBlank) { lines.push(''); }
        lines.push(hashes + inlineText);
        lines.push('');
        prevBlank = true;
      } else {
        lines.push(inlineText);
        prevBlank = false;
      }

    } else if (type === DocumentApp.ElementType.TABLE) {
      listCounters = {};
      if (!prevBlank) lines.push('');
      tableToMd_(child.asTable()).forEach(function(l) { lines.push(l); });
      lines.push('');
      prevBlank = true;

    } else if (type === DocumentApp.ElementType.HORIZONTAL_RULE) {
      listCounters = {};
      if (!prevBlank) lines.push('');
      lines.push('---');
      lines.push('');
      prevBlank = true;

    } else if (type === DocumentApp.ElementType.TABLE_OF_CONTENTS) {
      // Skip — MkDocs generates its own TOC from headings
      continue;
    }
    // All other types (inline images at block level, page breaks, etc.) skipped
  }

  var md = lines.join('\n');

  // ── Post-processing ────────────────────────────────────────────────────────
  // 0. Strip carriage returns (\r) — Google Docs sometimes embeds Windows
  //    line endings; ^M chars appear in the rendered output without this.
  md = md.replace(/\r/g, '');

  // 1. Strip [imageN] placeholders (e.g. [image1], [image12])
  md = md.replace(/\[image\d+\]/gi, '');

  // 2. Strip bold/italic whitespace-only artifacts from empty styled paragraphs
  //    e.g. "** **", "* *", "*** ***" — visually blank lines in the Doc
  md = md.replace(/^\*{1,3}\s+\*{1,3}$/gm, '');

  // 3. Collapse 3+ consecutive blank lines → 2 (one blank line between blocks)
  md = md.replace(/\n{3,}/g, '\n\n');

  // 4. Remove trailing whitespace on each line
  md = md.split('\n').map(function(l) { return l.replace(/\s+$/, ''); }).join('\n');

  return md.trim() + '\n';
}

/**
 * Return the Markdown heading prefix (e.g. "## ") for a ParagraphHeading enum,
 * or empty string for normal body text.
 */
function headingPrefix_(heading) {
  var H = DocumentApp.ParagraphHeading;
  // TITLE and SUBTITLE are Google Docs styling applied to body paragraphs; the
  // actual document title comes from doc.getName() and is emitted separately at
  // the top of the output. Treat these body styles as normal text to avoid
  // producing blank H1/H2 lines when the paragraph text is empty or decorative.
  if (heading === H.HEADING1) return '# ';
  if (heading === H.HEADING2) return '## ';
  if (heading === H.HEADING3) return '### ';
  if (heading === H.HEADING4) return '#### ';
  if (heading === H.HEADING5) return '##### ';
  if (heading === H.HEADING6) return '###### ';
  return '';
}

/**
 * Convert a Paragraph's inline children to Markdown.
 * Handles Text elements (with formatting) and skips InlineImages.
 */
function paraInlineToMd_(para) {
  var result = '';
  var numCh  = para.getNumChildren();
  for (var i = 0; i < numCh; i++) {
    var child = para.getChild(i);
    if (child.getType() === DocumentApp.ElementType.TEXT) {
      result += textElToMd_(child.asText());
    }
    // InlineImage, Equation, etc. — skipped
  }

  // Convert soft line breaks (Shift+Enter in Google Docs = \n inside a single
  // paragraph element) to Markdown hard line breaks (two trailing spaces + \n).
  // Without this, consecutive lines like a committee list collapse into one line
  // because Markdown ignores single newlines.
  return result.replace(/\n/g, '  \n');
}

/**
 * Convert a Text element (which can have mixed inline formatting across
 * character ranges) to a Markdown string.
 *
 * Uses getTextAttributeIndices() to get run-change boundaries efficiently,
 * avoiding a character-by-character scan on long paragraphs.
 */
function textElToMd_(textEl) {
  var full = textEl.getText();
  if (!full) return '';

  // getTextAttributeIndices() returns the start positions of each distinct
  // formatting run. We append `full.length` as the end sentinel.
  var indices    = textEl.getTextAttributeIndices();
  var boundaries = indices.concat([full.length]);
  var md         = '';

  for (var i = 0; i < boundaries.length - 1; i++) {
    var start = boundaries[i];
    var end   = boundaries[i + 1];
    var t     = full.substring(start, end);
    if (!t) continue;

    var bold    = !!textEl.isBold(start);
    var italic  = !!textEl.isItalic(start);
    var strike  = !!textEl.isStrikethrough(start);
    var font    = textEl.getFontFamily(start) || '';
    var mono    = (font === 'Courier New' || font === 'Roboto Mono' ||
                   font === 'Consolas'    || font === 'Source Code Pro');
    var link    = textEl.getLinkUrl(start);

    // Escape Markdown special chars in plain text runs only
    if (!mono) {
      t = t.replace(/\\/g, '\\\\')
            .replace(/\[/g,  '\\[')
            .replace(/\]/g,  '\\]');
    }

    if (mono) {
      // Inline code — use backticks; double-backtick if content contains backtick
      var tick = t.indexOf('`') >= 0 ? '``' : '`';
      t = tick + t + tick;
    } else if (bold || italic || strike) {
      // Markdown inline markers must not have leading/trailing spaces inside them
      // (e.g. "** text **" is not valid bold — the spaces break the parser).
      // Strip surrounding spaces from the text, apply markers, then reattach spaces.
      var leading  = t.match(/^\s*/)[0];
      var trailing = t.match(/\s*$/)[0];
      var inner    = t.slice(leading.length, t.length - trailing.length);
      if (inner) {
        if (strike)           inner = '~~' + inner + '~~';
        if (bold && italic)   inner = '***' + inner + '***';
        else if (bold)        inner = '**' + inner + '**';
        else if (italic)      inner = '*' + inner + '*';
      }
      t = leading + inner + trailing;
    }

    if (link) t = '[' + t + '](' + link + ')';
    md += t;
  }

  return md;
}

/**
 * Convert a Table element to a GitHub-flavoured Markdown pipe table.
 * First row is treated as the header row.
 * Inline formatting in cells is not currently preserved (plain text only).
 *
 * @returns {string[]} Array of Markdown lines.
 */
function tableToMd_(table) {
  var numRows = table.getNumRows();
  if (numRows === 0) return [];

  // Collect cell text, escaping pipes
  var rows = [];
  for (var r = 0; r < numRows; r++) {
    var row   = table.getRow(r);
    var cells = [];
    for (var c = 0; c < row.getNumCells(); c++) {
      var text = row.getCell(c).getText()
                    .replace(/\n/g, ' ')   // collapse multi-line cells to one line
                    .replace(/\|/g, '\\|') // escape any literal pipes
                    .trim();
      cells.push(text);
    }
    rows.push(cells);
  }

  var numCols = rows[0].length;
  var lines   = [];

  // Header row
  lines.push('| ' + rows[0].join(' | ') + ' |');
  // Separator row
  lines.push('| ' + rows[0].map(function() { return '---'; }).join(' | ') + ' |');
  // Body rows
  for (var r = 1; r < rows.length; r++) {
    var cells = rows[r].slice(0, numCols);
    while (cells.length < numCols) cells.push('');
    lines.push('| ' + cells.join(' | ') + ' |');
  }

  return lines;
}

// ── GitHub REST API — commit a file ───────────────────────────────────────────
/**
 * Create or update a file in the GitHub repo via the Contents API.
 * Fetches the current file SHA first (required for updates).
 *
 * Authenticates as the committee GitHub App via getInstallationToken_(), which
 * mints a short-lived installation token per run (no stored PAT).
 *
 * Requires Script Properties:
 *   GITHUB_OWNER  — GitHub username or org (e.g. "GOTOToastmasters").
 *   GITHUB_REPO   — Repository name (e.g. "gototoastmasters").
 *   GITHUB_BRANCH — Branch to commit to (defaults to "main").
 *   plus the GITHUB_APP_* properties read by getInstallationToken_().
 *
 * @param {string} repoPath  File path in the repo (e.g. "docs/roles.md").
 * @param {string} content   UTF-8 file content.
 * @param {string} message   Commit message.
 * @returns {string|null}    HTML URL of the commit, or null.
 */
/** Reads that might fail for a transient reason get this many extra attempts. */
var GITHUB_READ_RETRIES = 2;

/**
 * Reads a file's current state from the Contents API.
 *
 * Returns {found:true, sha, content} when it exists, {found:false} on a genuine 404,
 * and THROWS on anything else.
 *
 * That three-way split is the whole point. The previous version treated every non-200
 * as "the file is not there" and went on to PUT without a sha. GitHub rejects a create
 * over an existing file with `422 "sha" wasn't supplied` — so a failed *read* surfaced
 * as a confusing error about the *write*, naming neither the real status nor the request
 * that actually failed. That is what broke the Events page: the 422 was a symptom one
 * request downstream of the fault.
 *
 * An unknown read result must never be read as "absent".
 */
function githubReadFile_(apiUrl, branch, headers) {
  var lastCode = null, lastBody = '';

  for (var attempt = 0; attempt <= GITHUB_READ_RETRIES; attempt++) {
    if (attempt > 0) Utilities.sleep(1000 * attempt);  // 1s, then 2s

    var resp = UrlFetchApp.fetch(apiUrl + '?ref=' + encodeURIComponent(branch), {
      method:             'get',
      headers:            headers,
      muteHttpExceptions: true,
      // Not followed on purpose. A moved repo answers 3xx, and silently following it
      // would let GITHUB_OWNER/GITHUB_REPO stay wrong forever while reads appear to work.
      followRedirects:    false,
    });
    var code = resp.getResponseCode();

    if (code === 200) {
      var obj = JSON.parse(resp.getContentText());
      if (!obj || !obj.sha) {
        throw new Error('GitHub returned 200 for ' + apiUrl + ' but no sha. ' +
                        'If that path is a directory rather than a file, the caller is wrong.');
      }
      return { found: true, sha: obj.sha, content: obj.content || null };
    }

    if (code === 404) return { found: false };

    if (code >= 300 && code < 400) {
      throw new Error(
        'GitHub redirected (' + code + ') reading ' + apiUrl + '. GITHUB_OWNER / GITHUB_REPO ' +
        'most likely still name the pre-transfer path — GitHub redirects those at the API ' +
        'level, which is exactly what hides the misconfiguration. Point them at the current ' +
        'owner and repo.');
    }

    lastCode = code;
    lastBody = resp.getContentText().substring(0, 200);

    // Retry only what might pass next time: server errors, rate limiting, and the 403
    // GitHub uses for secondary limits. Other 4xx are settled answers.
    if (!(code >= 500 || code === 429 || code === 403)) break;
    console.log('[githubReadFile_] ' + code + ' reading ' + apiUrl + ' — retrying.');
  }

  throw new Error('Could not read ' + apiUrl + ' (HTTP ' + lastCode + '): ' + lastBody +
                  ' — refusing to guess whether the file exists.');
}

/** PUTs content, with `sha` when updating and without when creating. */
function githubWriteFile_(apiUrl, headers, repoPath, content, message, branch, sha) {
  var payload = {
    message: message,
    content: Utilities.base64Encode(content, Utilities.Charset.UTF_8),
    branch:  branch,
  };
  if (sha) payload.sha = sha;

  return UrlFetchApp.fetch(apiUrl, {
    method:             'put',
    headers:            Object.assign({}, headers, { 'Content-Type': 'application/json' }),
    payload:            JSON.stringify(payload),
    muteHttpExceptions: true,
    followRedirects:    false,
  });
}

function commitToGitHub_(repoPath, content, message) {
  var props  = PropertiesService.getScriptProperties();
  var token = getInstallationToken_();
  var owner  = props.getProperty('GITHUB_OWNER');
  var repo   = props.getProperty('GITHUB_REPO');
  var branch = props.getProperty('GITHUB_BRANCH') || 'main';

  if (!token || !owner || !repo) {
    throw new Error(
      'GitHub Script Properties not configured. ' +
      'Set GITHUB_OWNER and GITHUB_REPO in Project Settings → Script Properties ' +
      '(auth comes from the GITHUB_APP_* properties via getInstallationToken_()).'
    );
  }

  var apiUrl  = 'https://api.github.com/repos/' + owner + '/' + repo +
                '/contents/' + repoPath;
  var headers = {
    'Authorization': 'Bearer ' + token,
    'Accept':        'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  var existing = githubReadFile_(apiUrl, branch, headers);

  // Skip the PUT entirely if the new content is byte-identical to what is already on
  // GitHub. The Contents API answers an identical PUT with 200 and the EXISTING commit
  // (no new commit), which used to make callers think something changed and fire a false
  // "page auto-published" email.
  if (existing.found && existing.content) {
    var current = Utilities.newBlob(
      Utilities.base64Decode(existing.content.replace(/\n/g, ''), Utilities.Charset.UTF_8)
    ).getDataAsString('UTF-8');
    if (current === content) {
      console.log('[commitToGitHub_] ' + repoPath + ' unchanged — skipping commit.');
      return null;
    }
  }

  var putResp = githubWriteFile_(
    apiUrl, headers, repoPath, content, message, branch, existing.found ? existing.sha : null);
  var code = putResp.getResponseCode();

  // A 422 after we believed the file absent means it was created between our read and our
  // write — or that the read was wrong. Re-read and try once more rather than failing a
  // publish over a race we can simply resolve.
  if (code === 422 && !existing.found) {
    console.log('[commitToGitHub_] 422 creating ' + repoPath + ' — it exists after all; re-reading and retrying.');
    var recheck = githubReadFile_(apiUrl, branch, headers);
    if (recheck.found) {
      putResp = githubWriteFile_(apiUrl, headers, repoPath, content, message, branch, recheck.sha);
      code    = putResp.getResponseCode();
    }
  }

  var respObj = JSON.parse(putResp.getContentText());
  if (code !== 200 && code !== 201) {
    throw new Error('GitHub API ' + code + ' writing ' + repoPath + ': ' +
                    (respObj.message || JSON.stringify(respObj)));
  }

  return respObj.commit ? respObj.commit.html_url : null;
}


// ── Committee notification ────────────────────────────────────────────────────
/**
 * Email the committee account with a publish summary.
 * This is the audit safeguard — an unexpected publish is noticed immediately.
 */
/**
 * True when the pipeline has gone QUIET_HEARTBEAT_DAYS without sending anything.
 *
 * "Anything" means any notification, not just a heartbeat — a run that reports real
 * changes resets the clock, because it has already proved the pipeline is alive. That is
 * what keeps this from adding volume to a busy pipeline.
 *
 * Never having sent at all also counts as due, so the first quiet run after this ships
 * establishes the baseline rather than waiting a month to start counting.
 */
function heartbeatIsDue_() {
  var last = PropertiesService.getScriptProperties().getProperty(LAST_NOTIFY_PROP);
  if (!last) return true;
  var lastMs = parseInt(last, 10);
  if (isNaN(lastMs)) return true;
  return (Date.now() - lastMs) >= QUIET_HEARTBEAT_DAYS * 24 * 60 * 60 * 1000;
}

function notifyCommittee_(numChanged, errors) {
  var props  = PropertiesService.getScriptProperties();
  var owner  = props.getProperty('GITHUB_OWNER') || '';
  var repo   = props.getProperty('GITHUB_REPO')  || '';
  var repoUrl = owner && repo
    ? 'https://github.com/' + owner + '/' + repo + '/commits/main'
    : '(repo not configured)';

  var hasErrors   = !!(errors && errors.length > 0);
  var isHeartbeat = (numChanged === 0 && !hasErrors);

  var subject, body;

  if (isHeartbeat) {
    // Deliberately not phrased as "0 pages published", which reads like a failure report
    // for a run that did nothing wrong. The point of this email is the pipeline's own
    // existence, so that is what it says.
    subject = '[GOTO site] publish pipeline still running — nothing to report';
    body    = 'The publish pipeline has run normally for the last ' + QUIET_HEARTBEAT_DAYS +
              ' days with nothing to publish and no errors.\n\n' +
              'This note exists so that a working pipeline is not silent. Silence is also\n' +
              'what a stopped one produces, and telling those apart after the fact has\n' +
              'already cost this project a month.\n\n' +
              'Nothing needs doing. Recent commits: ' + repoUrl + '\n';
  } else {
    subject = '[GOTO site] ' + numChanged + ' page(s) auto-published';
    body    = numChanged + ' page(s) were automatically published to gototoastmasters.com.au.\n\n' +
              'Review commits: ' + repoUrl + '\n';
  }

  if (hasErrors) {
    body += '\nErrors (' + errors.length + '):\n' +
            errors.map(function(e) { return '  - ' + e; }).join('\n') + '\n';
  }

  body += '\n— GOTO Publish Pipeline (Apps Script)';

  try {
    GmailApp.sendEmail(NOTIFY_EMAIL, subject, body);
    // Only a delivered email resets the quiet clock. If the send throws, the next run
    // tries again rather than assuming the committee heard something they did not.
    props.setProperty(LAST_NOTIFY_PROP, String(Date.now()));
  } catch (e) {
    console.log('Failed to send notification email: ' + e.message);
  }
}

// ── Phase C: Eventbrite sync ──────────────────────────────────────────────────

/**
 * Fetches upcoming events from Eventbrite for the GOTO org and writes the
 * registration URL into the Meetings tab for any row whose date matches.
 *
 * Rules:
 *   - If a row has a Manual Eventbrite URL, it is never overwritten.
 *   - If Eventbrite returns an event on the same date, write its URL into
 *     the Eventbrite URL column.
 *
 * Requires Script Properties: EVENTBRITE_TOKEN, EVENTBRITE_ORG_ID.
 */
// One fetch per execution, shared by syncEventbriteUrls_ and publishEvents_. Apps Script
// keeps a script-level var for the life of a run, so the second caller is free.
var EVENTBRITE_BY_DATE_ = null;

/**
 * Eventbrite's live events for the org, keyed YYYY-MM-DD (Melbourne local, as Eventbrite
 * reports it). Returns null when the listing could not be read at all — no token, or an
 * API error — so callers can tell "nothing scheduled" from "did not ask".
 *
 * Each value: { url, name, published, venue, online }. Everything but url is best-effort:
 * the fields below are read from Eventbrite's event object, and anything missing is simply
 * absent from the value rather than guessed at. ebFieldReport_ logs what came back, so a
 * field that is never there shows up in the run log instead of silently doing nothing.
 */
function eventbriteByDate_() {
  if (EVENTBRITE_BY_DATE_ !== null) return EVENTBRITE_BY_DATE_;

  var props = PropertiesService.getScriptProperties().getProperties();
  var token = props['EVENTBRITE_TOKEN'];
  var orgId = props['EVENTBRITE_ORG_ID'] || '111570638511';

  if (!token) {
    console.log('[eventbrite] EVENTBRITE_TOKEN not set — skipping.');
    return null;
  }

  var allEvents = [];
  var page      = 1;
  var hasMore   = true;
  while (hasMore) {
    // expand=venue brings the venue object inline; without it the response carries only a
    // venue_id and the address would need a second call per event.
    var pageUrl = 'https://www.eventbriteapi.com/v3/organizers/' + orgId +
                  '/events/?status=live&order_by=start_asc&expand=venue&page=' + page;
    var resp = UrlFetchApp.fetch(pageUrl, {
      headers: { 'Authorization': 'Bearer ' + token },
      muteHttpExceptions: true,
    });
    if (resp.getResponseCode() !== 200) {
      console.log('[eventbrite] API error ' + resp.getResponseCode() + ': ' +
                 resp.getContentText().substring(0, 200));
      return null;
    }
    var body = JSON.parse(resp.getContentText());
    (body.events || []).forEach(function(ev) { allEvents.push(ev); });
    var pg  = body.pagination;
    hasMore = !!(pg && pg.has_more_items);
    page++;
  }
  console.log('[eventbrite] Fetched ' + allEvents.length + ' live event(s).');

  var byDate = {};
  allEvents.forEach(function(ev) {
    var dateKey = ev.start.local.substring(0, 10);
    byDate[dateKey] = {
      url:       ev.url,
      name:      (ev.name || {}).text || '',
      published: ev.published || '',
      venue:     ev.venue || null,
      online:    ev.online_event === true
    };
  });

  ebFieldReport_(byDate);
  EVENTBRITE_BY_DATE_ = byDate;
  return byDate;
}

/**
 * Says which of the best-effort fields actually arrived. These names come from Eventbrite's
 * API docs, which are only partly machine-readable, so the first real run is what confirms
 * them — this line is how that gets noticed rather than quietly producing nothing.
 */
function ebFieldReport_(byDate) {
  var keys = Object.keys(byDate);
  if (!keys.length) return;
  var withPublished = 0, withVenue = 0, online = 0;
  keys.forEach(function(k) {
    if (byDate[k].published) withPublished++;
    if (byDate[k].venue && byDate[k].venue.address) withVenue++;
    if (byDate[k].online) online++;
  });
  console.log('[eventbrite] of ' + keys.length + ' event(s): ' + withPublished +
              ' with a published date, ' + withVenue + ' with a venue address, ' +
              online + ' marked online.');
  if (!withPublished) {
    console.log('[eventbrite] no event carried "published" — offers.validFrom will be ' +
                'omitted. Check the field name against a live API response.');
  }
}

/** schema.org Place for an Eventbrite venue, or null if it has no usable address. */
function ebPlace_(venue) {
  if (!venue) return null;
  var a = venue.address || {};
  var street = [a.address_1, a.address_2].filter(function(x) { return !!x; }).join(', ');
  if (!street || !a.city) return null;
  return {
    '@type': 'Place',
    'name': venue.name || street,
    'address': {
      '@type': 'PostalAddress',
      'streetAddress': street,
      'addressLocality': a.city,
      'addressRegion': a.region || 'VIC',
      'postalCode': a.postal_code || '',
      'addressCountry': a.country || 'AU'
    }
  };
}

function syncEventbriteUrls_() {
  var eventByDate = eventbriteByDate_();
  if (eventByDate === null) return;

  var ss    = SpreadsheetApp.openById(getMeetingsSsId_());
  var sheet = ss.getSheetByName(MEETINGS_TAB);
  if (!sheet) { console.log('[syncEventbrite] Meetings tab not found.'); return; }

  var lastCol      = sheet.getLastColumn();
  var headers      = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var autoUrlCol   = headers.indexOf('Eventbrite URL');
  var manualUrlCol = headers.indexOf('Manual Eventbrite URL');

  if (autoUrlCol < 0) {
    console.log('[syncEventbrite] "Eventbrite URL" column missing — run fixMasterSchema() first.');
    return;
  }

  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return;

  var data    = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  var updated = 0;

  data.forEach(function(row, i) {
    var rowNum  = i + 2;
    var rawDate = row[0]; // Date is always column 1
    if (!rawDate) return;
    if (manualUrlCol >= 0 && row[manualUrlCol]) return; // manual URL wins

    var d = parseMeetingDate_(rawDate);
    if (!d) return;
    var dateKey = Utilities.formatDate(d, 'Australia/Melbourne', 'yyyy-MM-dd');
    var match   = eventByDate[dateKey];
    var current = row[autoUrlCol] || '';
    var newUrl  = match ? match.url : '';

    if (newUrl && newUrl !== current) {
      sheet.getRange(rowNum, autoUrlCol + 1).setValue(newUrl);
      console.log('[syncEventbrite] Row ' + rowNum + ' (' + dateKey + '): ' + newUrl);
      updated++;
    }
  });

  SpreadsheetApp.flush();
  console.log('[syncEventbrite] ' + updated + ' row(s) updated.');
}

// ── Phase C: Events page generator ───────────────────────────────────────────

/**
 * Reads the Meetings tab and generates docs/events.md, committing to GitHub.
 * Only upcoming meetings (date >= today) are included.
 * Returns true if the commit went through.
 */
function publishEvents_() {
  var ss    = SpreadsheetApp.openById(getMeetingsSsId_());
  var sheet = ss.getSheetByName(MEETINGS_TAB);
  if (!sheet || sheet.getLastRow() < 2) {
    console.log('[publishEvents] Meetings tab empty — skipping.');
    return false;
  }

  var lastCol      = sheet.getLastColumn();
  var headers      = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var autoUrlCol   = headers.indexOf('Eventbrite URL');
  var manualUrlCol = headers.indexOf('Manual Eventbrite URL');
  var esIdCol      = headers.indexOf('Easy-Speak Thread ID');
  var TYPE_COL     = 1; // col 2 = Type (0-based index 1)

  var today = new Date();
  today.setHours(0, 0, 0, 0);

  var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, lastCol).getValues();

  // Same fetch syncEventbriteUrls_ just used, so this costs nothing extra. It supplies the
  // listing date and the real venue; a meeting with no Eventbrite listing simply has none.
  var ebByDate = eventbriteByDate_() || {};

  var upcoming = [];
  data.forEach(function(row) {
    var rawDate = row[0];
    if (!rawDate) return;
    var d = parseMeetingDate_(rawDate);
    if (!d || d < today) return;
    var url  = (manualUrlCol >= 0 && row[manualUrlCol]) ? row[manualUrlCol]
             : (autoUrlCol   >= 0 ? row[autoUrlCol]   : '');
    var esId = (esIdCol >= 0 && row[esIdCol]) ? String(row[esIdCol]).trim() : '';
    var key  = Utilities.formatDate(d, 'Australia/Melbourne', 'yyyy-MM-dd');
    upcoming.push({ date: d, type: (row[TYPE_COL] || '').trim(), url: url || '', esId: esId,
                    eb: ebByDate[key] || null });
  });

  upcoming.sort(function(a, b) { return a.date - b.date; });

  var lines = [
    '# Upcoming Events',
    '',
    '_This page updates automatically from the meeting schedule._',
    '',
    '[→ Agenda for our next meeting on Easy-Speak](https://easy-speak.org/view_meeting.php?c=13017&show=next)',
    '',
  ];

  if (upcoming.length === 0) {
    lines.push('No upcoming events scheduled at this time. Check back soon!');
    lines.push('');
  } else {
    upcoming.forEach(function(ev) {
      var dateFmt = Utilities.formatDate(ev.date, 'Australia/Melbourne', 'EEEE d MMMM yyyy');
      var label   = meetingWording_(ev.type).name;

      lines.push(ev.url ? '## [' + label + '](' + ev.url + ')' : '## ' + label);
      lines.push('');
      lines.push('**' + dateFmt + '** &nbsp;·&nbsp; 5:30 PM ' + melbourneZoneLabel_(ev.date) + ' &nbsp;·&nbsp; Melbourne CBD');
      lines.push('');
      if (ev.url) {
        lines.push('[Register on Eventbrite ↗](' + ev.url + ')');
        lines.push('');
      }
      if (ev.esId) {
        lines.push('[View agenda on Easy-Speak ↗](https://easy-speak.org/view_meeting.php?t=' + ev.esId + ')');
        lines.push('');
      }
      lines.push('---');
      lines.push('');
    });
  }

  var jsonLd = eventsJsonLd_(upcoming);
  if (jsonLd) {
    lines.push(jsonLd);
    lines.push('');
  }

  // The code-version stamp — see PUBLISH_CODE_VERSION. Unconditional: a page with no
  // upcoming meetings still has to say which code generated it. It is part of the content
  // commitToGitHub_ compares, so a deploy whose only visible effect is a new version still
  // produces a commit, and that commit is the evidence the push landed.
  lines.push('<!-- goto-publish-pipeline code-version: ' + PUBLISH_CODE_VERSION + ' -->');
  lines.push('');

  var md     = lines.join('\n');
  var result = commitToGitHub_('docs/events.md', md, 'auto: refresh Events page from meeting schedule');

  // Said only when it is true. This used to print unconditionally, so a run logged
  // "unchanged — skipping commit" and "events.md committed" one line apart, and anyone
  // reading the log to find out whether the Events page had actually published was told
  // both things at once.
  if (result) {
    console.log('[publishEvents] events.md committed with ' + upcoming.length + ' upcoming event(s).');
  } else {
    console.log('[publishEvents] events.md already current (' + upcoming.length + ' upcoming event(s)) — nothing committed.');
  }
  return !!result;
}

/**
 * schema.org Event JSON-LD for the upcoming meetings, as a <script> block for the
 * foot of events.md, or '' when there are none. One Event per dated meeting, so
 * search engines get a concrete startDate for each.
 *
 * These are now the site's only Events. The home page used to carry a recurring one
 * as well, but Google does not read eventSchedule for Event rich results, so it could
 * never validate — see the comment standing in its place in theme/main.html.
 *
 * The venue comes from Eventbrite when the meeting is listed there, so an event held
 * online or at a different address says so instead of inheriting the dinner venue.
 * FALLBACK_VENUE covers a meeting with no listing yet, and matches the Organization block
 * in theme/main.html — keep those two in step.
 *
 * The name and description come from MEETING_TYPE_WORDING rather than the Type cell: the
 * Type column is a code other code keys off, and "Regular" is no use as the title of a
 * search result.
 */
var EVENTBRITE_ORG_URL = 'https://www.eventbrite.com.au/o/goto-toastmasters-111570638511';

// Where the monthly dinner is held. Used when Eventbrite has no venue for a meeting —
// usually because it is not listed yet. A listed meeting uses Eventbrite's own venue, so
// one held elsewhere says so rather than inheriting this.
var FALLBACK_VENUE = {
  '@type': 'Place',
  'name': 'Mail Exchange Hotel',
  'address': {
    '@type': 'PostalAddress',
    'streetAddress': '688 Bourke Street',
    'addressLocality': 'Melbourne',
    'addressRegion': 'VIC',
    'postalCode': '3000',
    'addressCountry': 'AU'
  }
};

function eventsJsonLd_(upcoming) {
  if (!upcoming.length) return '';

  var events = upcoming.map(function(ev) {
    var day     = Utilities.formatDate(ev.date, 'Australia/Melbourne', 'yyyy-MM-dd');
    var offset  = melbourneOffset_(ev.date);
    var wording = meetingWording_(ev.type);
    var eb      = ev.eb || {};
    // The sheet's URL normally wins, but Eventbrite's own is better than the generic
    // organiser page when the row has not been synced yet.
    var book    = ev.url || eb.url || EVENTBRITE_ORG_URL;

    // Where it actually is, in order of what we can trust: Eventbrite says online, then
    // Eventbrite's own venue, then the usual dinner venue. The fallback is right for a
    // meeting with no listing yet; it is a guess for anything held elsewhere, which is
    // why a real venue wins.
    var place, mode;
    if (eb.online) {
      place = { '@type': 'VirtualLocation', 'url': book };
      mode  = 'https://schema.org/OnlineEventAttendanceMode';
    } else {
      place = ebPlace_(eb.venue) || FALLBACK_VENUE;
      mode  = 'https://schema.org/OfflineEventAttendanceMode';
    }

    return {
      '@type': 'Event',
      // Not the raw Type cell: "Regular" would be the headline on every search result.
      'name': wording.name,
      'description': wording.description,
      'startDate': day + 'T17:30:00' + offset,
      'endDate': day + 'T21:30:00' + offset,
      'eventAttendanceMode': mode,
      'eventStatus': 'https://schema.org/EventScheduled',
      // The club's own banner artwork, not Toastmasters International's masthead —
      // same reasoning as the logo note in theme/main.html. Google lists image as
      // recommended for Event rich results.
      'image': 'https://gototoastmasters.com.au/assets/img/goto-toastmasters-banner.png',
      'location': place,
      'offers': {
        '@type': 'Offer',
        'name': 'Guest ticket',
        'description': 'Standard guest fee covering the meal. Booking early may be cheaper and booking at late notice more expensive.',
        'price': '55',
        'priceCurrency': 'AUD',
        // Meetings are listed here only while upcoming, and the club does not sell out a
        // dinner booking, so an upcoming meeting is always bookable.
        'availability': 'https://schema.org/InStock',
        // When Eventbrite listed it: the moment the ticket went on sale. Omitted rather
        // than invented when there is no listing to ask.
        'validFrom': eb.published || undefined,
        'url': book
      },
      'organizer': { '@id': 'https://gototoastmasters.com.au/#organization' },
      // The club runs the programme; the speakers are its members on the night and are
      // not known in advance. Google lists performer as recommended for Event.
      'performer': { '@id': 'https://gototoastmasters.com.au/#organization' }
    };
  });

  // Escape '<' so a sheet value containing "</script>" cannot end the block early.
  var json = JSON.stringify({ '@context': 'https://schema.org', '@graph': events }, null, 2)
    .replace(/</g, '\\u003c');
  return '<script type="application/ld+json">\n' + json + '\n</script>';
}

/**
 * Melbourne's UTC offset ("+11:00" or "+10:00") for a meeting on the given date.
 * Probed at 07:30 UTC that day (5:30 PM AEST, 6:30 PM AEDT), so a changeover Sunday
 * gets the offset in force at the meeting rather than at midnight.
 */
function melbourneOffset_(d) {
  var day   = Utilities.formatDate(d, 'Australia/Melbourne', 'yyyy-MM-dd').split('-');
  var probe = new Date(Date.UTC(parseInt(day[0], 10), parseInt(day[1], 10) - 1, parseInt(day[2], 10), 7, 30));
  return Utilities.formatDate(probe, 'Australia/Melbourne', 'XXX');
}

/**
 * The zone label for a meeting on the given date: AEDT in daylight saving, AEST
 * otherwise. Mapped from the offset rather than the 'z' pattern, because 'z' may
 * come back as "GMT+11:00" instead of an abbreviation. An offset that is neither
 * says "Melbourne time" rather than guess.
 */
function melbourneZoneLabel_(d) {
  var offset = melbourneOffset_(d);
  if (offset === '+11:00') return 'AEDT';
  if (offset === '+10:00') return 'AEST';
  return 'Melbourne time';
}

/**
 * Parse a date value from the Meetings sheet.
 * Handles Date objects, ISO strings, and DD/MM/YYYY strings.
 */
function parseMeetingDate_(val) {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  var s  = val.toString().trim();
  var au = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (au) {
    var yy = parseInt(au[3], 10), mm = parseInt(au[2], 10), dd = parseInt(au[1], 10);
    var au_d = new Date(yy, mm - 1, dd);
    // JS rolls impossible dates forward rather than rejecting them: 31/02/2026 becomes
    // 3 Mar, 29/02/2027 becomes 1 Mar, 32/13/2026 becomes 1 Feb 2027. Left alone, a typo
    // in the Meetings sheet would publish a meeting on a date nobody scheduled — and the
    // Events page is what members plan around. Reject it instead; the row is then dropped
    // and the mistake stays visible in the sheet.
    if (au_d.getFullYear() !== yy || au_d.getMonth() !== mm - 1 || au_d.getDate() !== dd) {
      return null;
    }
    return au_d;
  }
  var d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

// ── Trigger setup (run once) ──────────────────────────────────────────────────
/**
 * Create the daily time-based trigger for publishAll().
 * Run this function once from the Apps Script editor after deploying.
 * Safe to re-run — won't create a duplicate trigger.
 */
function createDailyTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'publishAll') {
      console.log('Daily trigger already exists — skipping.');
      return;
    }
  }
  ScriptApp.newTrigger('publishAll')
    .timeBased()
    .everyDays(1)
    .atHour(3) // 3am Melbourne time
    .create();
  console.log('Daily trigger created (runs at 3am Melbourne time).');
}

/**
 * Remove the daily trigger (for maintenance / debugging).
 */
function removeDailyTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'publishAll') {
      ScriptApp.deleteTrigger(t);
      console.log('Daily trigger removed.');
    }
  });
}
/**
 * GitHub App authentication for the GOTO publish pipeline.
 *
 * Replaces the static GITHUB_TOKEN PAT with short-lived GitHub App
 * installation tokens (auto-expire after 1 hour, no manual rotation).
 *
 * Requires these Script Properties (Project Settings → Script Properties):
 *   GITHUB_APP_ID           - the App's numeric App ID
 *   GITHUB_APP_INSTALL_ID   - the installation ID (from the install URL)
 *   GITHUB_APP_PRIVATE_KEY  - the PKCS#8 private key, base64-encoded to a
 *                             single line (see below)
 *
 * KEY SETUP (do once, on your machine):
 *   1. GitHub issues the key in PKCS#1 ("BEGIN RSA PRIVATE KEY"); Apps Script's
 *      signer needs PKCS#8. Convert it:
 *        openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt \
 *          -in github-app.private-key.pem -out app-pkcs8.pem
 *   2. Base64-encode the PKCS#8 key to a single line (avoids Script Properties
 *      mangling the PEM newlines):
 *        openssl base64 -A -in app-pkcs8.pem
 *   3. Paste that single line into GITHUB_APP_PRIVATE_KEY.
 *
 * The code base64-decodes it back to a pristine PEM at runtime, so no
 * whitespace repair is needed.
 */
function getInstallationToken_() {
  var cache  = CacheService.getScriptCache();
  var cached = cache.get('gh_inst_token');
  if (cached) return cached;

  var props     = PropertiesService.getScriptProperties();
  var appId     = props.getProperty('GITHUB_APP_ID');
  var installId = props.getProperty('GITHUB_APP_INSTALL_ID');
  var pemB64    = props.getProperty('GITHUB_APP_PRIVATE_KEY');
  if (!appId || !installId || !pemB64) {
    throw new Error('GitHub App not configured: set GITHUB_APP_ID, ' +
                    'GITHUB_APP_INSTALL_ID, GITHUB_APP_PRIVATE_KEY.');
  }

  // Decode the base64-stored key back into a proper PEM string.
  // .trim() guards against a stray trailing newline in the stored value.
  var pem = Utilities.newBlob(Utilities.base64Decode(pemB64.trim()))
                     .getDataAsString();

  // 1. Build a short-lived App JWT (max 10 min; backdate iat 30s for clock skew).
  var now    = Math.floor(Date.now() / 1000);
  var header = { alg: 'RS256', typ: 'JWT' };
  var claims = { iat: now - 30, exp: now + 540, iss: appId };
  var b64url = function (obj) {
    return Utilities.base64EncodeWebSafe(JSON.stringify(obj)).replace(/=+$/, '');
  };
  var signingInput = b64url(header) + '.' + b64url(claims);
  var sigBytes     = Utilities.computeRsaSha256Signature(signingInput, pem);
  var jwt          = signingInput + '.' +
                     Utilities.base64EncodeWebSafe(sigBytes).replace(/=+$/, '');

  // 2. Exchange the JWT for a 1-hour installation token.
  var resp = UrlFetchApp.fetch(
    'https://api.github.com/app/installations/' + installId + '/access_tokens',
    {
      method:  'post',
      headers: {
        'Authorization':        'Bearer ' + jwt,
        'Accept':               'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      muteHttpExceptions: true,
    }
  );
  var code = resp.getResponseCode();
  var body = JSON.parse(resp.getContentText());
  if (code !== 201) {
    throw new Error('GitHub App token exchange failed (' + code + '): ' +
                    (body.message || resp.getContentText()));
  }

  // Token lives 60 min; cache 50 min so one publishAll() run reuses it.
  cache.put('gh_inst_token', body.token, 3000);
  return body.token;
}

// ── Helper ────────────────────────────────────────────────────────────────────
function repeatStr(s, n) {
  var r = '';
  for (var i = 0; i < n; i++) r += s;
  return r;
}
