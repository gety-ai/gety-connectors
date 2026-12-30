# Gmail Connector

This Gety connector indexes Gmail messages as markdown documents. It calls the
Gmail REST API with an access token from Gety's OAuth framework; the user
registers their own Google OAuth client ([SETUP.md](SETUP.md),
[中文](SETUP.zh-CN.md)).

> Status: waiting for Gety's connector OAuth framework. The manifest's `oauth`
> block needs Gety 0.8.0, and `vendor/gety-deno` is synced to an unreleased Gety
> commit that adds `this.oauth`; it must be re-synced to the release before
> publishing. Tests use a fake Gmail API.

## Scope

- One document per message (`doc_type: "gmail:message"`, id = Gmail message id),
  markdown with From, To, Cc, date, user labels, attachment names and the body.
  The doc link opens the conversation in Gmail.
- Indexes inbox, sent, archived and labelled mail. Never indexes spam, trash,
  drafts or chats; mail moved to spam or trash later is removed.
- **Backfill range** (30 days, 90 days, 1 year, all mail; default 1 year): how
  far back the first sync goes, newest first. Widening it fetches the older
  interval; narrowing it keeps what is indexed. New mail is always indexed.
- **Skip Promotions and Social** (default on): leaves out mail Gmail files under
  those categories. Changing it re-checks the mailbox (a resync).
- The HTML version of a message is converted to markdown (links, lists, quotes,
  code and data tables kept; layout tables, hidden text and images dropped, an
  image keeping its alt text). A plain-text-only message is shown as written,
  with its links made clickable. Bodies over 1 MiB are truncated, forwarded
  messages are expanded, and charsets such as GBK, Big5 and ISO-2022-JP are
  decoded. Attachments are listed by name, type and size, not downloaded.

## Sync

- The first sync takes the mailbox's history id, then lists the backfill range
  newest first, page by page (100 messages), and fetches each message in full.
  From that first poll on, every poll first applies `history.list` changes: new
  mail, permanent deletions, and label changes that matter (trash, spam, user
  labels, skipped categories); a changed message is fetched again and judged by
  its current labels. The backfill then continues with the rest of the poll (at
  least half of its message budget while history is busy), so new mail is
  searchable within a poll even while a large mailbox is still backfilling.
- A backfill covers mail received up to its start; later mail comes from
  history. It resumes from the date it reached, with a week of overlap to
  tolerate mail listed out of date order, skipping messages already indexed, not
  from a stored page position, so mail deleted between polls cannot make it skip
  messages.
- When the history id has expired (Gmail keeps about a week), a resync lists
  every in-scope id within one poll, deletes what Gety had before the resync
  that Gmail no longer has, and fetches what is not confirmed indexed. New mail
  keeps arriving from the new history id meanwhile. Listing the ids must fit in
  one poll (about 400,000 messages at the paced rate); for a larger mailbox it
  starts over each poll, so mail deleted while the history id was expired stays
  indexed until a listing completes.
- Requests are paced at 4,940 quota units a minute, below Gmail's 6,000 per
  user, about 80 messages a minute: 10,000 messages take about 2 h 45 min. A
  poll stops after 1,200 messages, 15 minutes or 5 minutes before the access
  token expires, and the next poll (5 minutes later) continues.
- The connector keeps the ids it handed to Gety in its data directory
  (`index-<gen>.log`) to reconcile deletions; it never stores mail content
  there. Gety clears it when the connector is disconnected.
- Logs carry phases, counts and error codes, never subjects, addresses or
  bodies.

## Limits

- A resync does not refetch mail it confirms is indexed, so such a document
  keeps the user labels it had until the message's next relevant change.
- Renaming a user label updates documents only as they change.
- Read state, stars, archiving and IMPORTANT are not part of the document and
  never cause a refetch.

## Files

- `src/index.ts`: poll orchestration (backfill, extend, history, resync).
- `src/gmail.ts`: Gmail API client, retries and response checks; `src/rate.ts`:
  cost-paced rate limiter; `src/budget.ts`: per-poll budget.
- `src/filter.ts`: sync scope; `src/render.ts`, `src/html.ts`: message to
  markdown.
- `src/index_log.ts`: the id log and resync enumeration files in `dataDir`.
- `src/fake_gmail.ts`: in-memory Gmail API for tests.

## Build

```bash
deno task verify
deno task build
```
