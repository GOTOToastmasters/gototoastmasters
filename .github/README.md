# CI for the GOTO Toastmasters site

| File | What it does |
|---|---|
| `workflows/deploy.yml` | builds the MkDocs site and publishes it to `gh-pages` |
| `workflows/tests.yml` | runs the node suites and both watchdog harnesses on every pull request |
| `workflows/deploy-watchdog.yml` | daily check that the site is still actually deploying |
| `workflows/publish-staleness.yml` | daily check that the deployed publish pipeline is the code on `main` |
| `test-deploy-watchdog.sh` | runs the deploy watchdog's logic against fixtures, offline |
| `test-publish-staleness.sh` | runs the staleness check's logic against fixtures, offline |

The two watchdogs answer two different questions. **Is the site deploying at all?** and **is
the thing that generates it the code we reviewed?** Both were answered "yes, obviously" right
up to the day they weren't.

---

## Why the deploy watchdog exists

The site once went **a month** without deploying and nobody knew.

The repository transfer into `GOTOToastmasters` left the Actions policy at `local_only`,
which rejects `actions/checkout` and `actions/setup-python`. Every run ended in
`startup_failure` — the job never started, so there was no build log, no annotation, and
nothing to read. `gh-pages` last built 2026-07-28; the live site served that content until
2026-08-30.

Nothing reported it, and each component was telling the truth:

- the publish pipeline reported success, because its job ends at the commit
- `deploy.yml` produced no failing build, because it never got as far as building
- the daily notification emails had gone quiet for an unrelated reason

The Events page drives meeting attendance, and it was a month stale.

### What it checks

1. **Is `gh-pages` fresh?** Catches the case nothing else can see — a deploy that never
   ran looks identical to a quiet week from the runs API.
2. **How did the last `deploy.yml` run end?** Including `startup_failure`, which is the one
   a build-failure check misses.
3. **Has `deploy.yml` run at all recently?** Its `push` trigger only fires on `docs/**`,
   `mkdocs.yml` and `theme/**`, so a long gap is plausible — but not a fortnight-long one.

Thresholds are generous (14 days) on purpose. These catch "this has stopped", not "this is
late". An alert that fires on a quiet fortnight is one people learn to skim past.

---

## Why the staleness check exists

The publish pipeline is an Apps Script project, and `clasp push` is a manual step. Merging
a pull request does not perform it and nothing in this repository can. So the reviewed code
and the running code drift apart silently, and **everything stays green while they do** —
the pipeline polls, commits, emails and reports success, just from the old source.

Found on 2026-12-09: the deployed script predated 16 October, so four merged commits had
never reached the site. The per-meeting `Event` JSON-LD was among them, so the Events page
carried no structured data at all and a Rich Results Test showed only the home page's
block. So was the daylight-saving fix, so meetings from January to March were advertised
in the wrong time zone.

Neither existing monitor could see it, and again each was honest. The deploy watchdog reads
`deploy.yml`'s run history, which was fine. The pipeline's own heartbeat
(`QUIET_HEARTBEAT_DAYS`) reports that the pipeline is alive, which it was. Nothing compared
versions.

### How it knows, with no credentials

Apps Script cannot tell you which version of itself is running, and reading a project's
source from outside needs the Apps Script API and a standing OAuth grant — the opposite
direction to the PAT this pipeline deliberately gave up.

So the pipeline publishes its version instead. Every run stamps `PUBLISH_CODE_VERSION` into
the foot of `docs/events.md`:

```html
<!-- goto-publish-pipeline code-version: 027ca8565f47 -->
```

That line is written by whatever is actually deployed — it is the one fact about the running
project observable from outside it. The check compares it with the constant declared in
`script-publish/publish.js` on `main`. Equal means what is running is what was reviewed.
Unequal means someone merged and did not push. Both are public files, so the check needs
nothing beyond its own repo-scoped token.

**The version is a content hash, not a number anyone picks.** `tests/publish-version.test.js`
computes it over the files clasp pushes and fails until the constant matches, printing the
value to paste in. That costs one mechanical step per pull request touching
`script-publish/` — and it is the point. A version someone has to remember to bump is a
version that silently stops being bumped, and a staleness check reading a frozen version
reports healthy for ever. That is worse than no check, because it looks like one.

There is a **three-day grace period**, measured from the last change to `script-publish/`.
A merge and its deploy are not simultaneous: the pipeline stamps the new version on its next
nightly run, and the deploy may wait for an evening or a weekend. Three days covers that
without letting a real two-month drift sit undetected for a week.

### What it cannot catch

**A deploy of something other than `main`.** The stamp says which source was pushed, not
where that source came from, so pushing local edits whose constant happens to match `main`
reads as healthy. It is a drift detector, not an attestation.

---

## How they tell you

Each opens **one** GitHub issue — labelled `deploy-watchdog` and `publish-stale`
respectively — and closes it automatically when things recover. While a problem is open it
says nothing further: no daily "still broken" comment. One notification per incident, not
per check, because a daily alert earns a filter rule and then the real one is filtered
along with it.

## Why they use no actions

There is deliberately not one `uses:` line in either watchdog. Every step is a plain `run:`
using the preinstalled `gh` CLI.

`startup_failure` is what happens when a workflow cannot resolve its actions. A watchdog
built out of actions could therefore be killed by the exact condition it exists to detect,
and would die the same silent way. These have nothing to resolve.

That also means no checkout, which is why their logic is inline in the YAML rather than in
`.github/scripts` — that directory is unreachable without `actions/checkout`. Each harness
extracts the real inline block and runs it, so there is no second copy to drift. Both
harnesses also assert that their workflow still has no `uses:` line, so the property cannot
be lost by accident.

`test-publish-staleness.sh` goes one step further: its healthy case uses the **real**
`publish.js` and an `events.md` **generated by it**, not handwritten fixtures. If the stamp
the pipeline writes and the pattern the check greps for ever diverge, that test goes red —
whereas a handwritten fixture would agree with a check that no longer matches reality.

## What neither can catch

**Its own absence.** GitHub disables scheduled workflows in a repository with no activity
for 60 days, and a disabled cron is silent like everything else here. This repo commits most
days, so that is unlikely rather than impossible. These are a reduction in risk, not a
guarantee.

## Running the tests

```bash
./.github/test-deploy-watchdog.sh
```

```bash
./.github/test-publish-staleness.sh
```

Both are offline: `gh` is faked from fixtures and nothing touches the network, the
repository or any issue. They need `python3` with `pyyaml`; the deploy one also needs `jq`,
and the staleness one needs `node`. `tests.yml` runs both on every pull request.
