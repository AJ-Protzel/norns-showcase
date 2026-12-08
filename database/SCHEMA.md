# What the database actually holds

A snapshot of the live schema, first taken 2026-09-09 and kept up by hand since
(each table's row count carries the date it was read), plus the rules the
columns imply but cannot enforce. **Read this before writing anything**, especially
before changing a value some routine or the page writes.

`functions.sql` beside it holds every function body, generated with
`pg_get_functiondef` — logic has to be kept as logic, and it is the one part of
the schema this document cannot describe in prose.

**There is no rebuild script and no migration folder.** The numbered migrations
were deleted on 2026-09-09: every one had been applied, and `001` — the file
claiming to reproduce the system — still created a `accountant_wedding_vendors`
table dropped four days earlier. A rebuild script that rebuilds the wrong schema
is worse than none, and git holds all eight files if the reasoning is ever
wanted (`git log -- database/`).

When this document and the live database disagree, the database is right.
Regenerate from the query below rather than trusting the page.

Twice now a change has been made in two places and not the third. On 2026-09-08
the phases were consolidated and both the routine and the page were updated to
say `sweep` — but the CHECK constraint still allowed only the old values, so the
first run could not open its run row, *and could not write a failed row either*,
because that insert names the same rejected column. It failed silently. The same
day, the page was written to look for `action = 'draft'` where the table only
accepts `'drafted'`; that one had not fired yet.

Both were the same mistake: an allowed-value list living in the database, and a
second copy of it living in someone's head. This file is that list, written down.

## Regenerating it

This snapshot is hand-maintained and will drift. When in doubt, ask the database
rather than trusting the page below:

```sql
-- every CHECK constraint and what it allows
select rel.relname||'.'||con.conname||' = '||pg_get_constraintdef(con.oid)
  from pg_constraint con
  join pg_class rel on rel.oid = con.conrelid
  join pg_namespace n on n.oid = rel.relnamespace
 where n.nspname = 'public' and con.contype = 'c'
 order by rel.relname;
```

## Constrained values — the ones that bite

Anything written outside these lists is rejected outright. There is no partial
write and no coercion.

| Column | Allowed |
|---|---|
| `norns_run_logs.job` | **`email_sweep`** `bank_feed` |
| `norns_run_logs.status` | `running` `ok` `failed` `skipped` |
| `norns_run_logs.job` | `email_sweep` `bank_feed` **`weekly_review`** (2026-11-09) |
| `norns_mail_watch.extract_mode` | `off` `shadow` `live` (2026-11-09) |
| `norns_alerts_mail_decisions.topic` | `Jobs` `Housing` `Wedding` `Money` `People`, or NULL: the label Requires Action mail would otherwise get |
| `norns_run_api_usage.purpose` | `sort` `ask` `extract` `note` (rows before 2026-11-09 are `sort`, the reply question included) |
| `norns_mail_extractions.status` | `pending` `done` `failed` `expired`; `auth` `pass` `fail` `none`; `mode` `shadow` `live` |
| `norns_mail_actions.kind` | `event`; `key` unique: `note:<todo id>` or `mail:<message id>:<n>` |
| `norns_mail_log.action` | `labeled` **`drafted`** `trashed` `blocked` `skipped` (`trashed`, `blocked`: rows before 2026-11-11) |
| `norns_mail_blocklist.status` | `Watching` `Blocked` (empty since 2026-11-11: nothing is blocked) |
| `norns_mail_rules.label` | `Requires Action` `Jobs` `Money` `People` `Save` `Deliveries` `Spam` (2026-11-11; `Deliveries` 2026-11-12) |
| `norns_alerts_mail_decisions.label` | `Requires Action` `Jobs` `Money` `People` `Save` `Deliveries` (2026-11-12) `Junk` (on the Spam check sheet) `Spam` `Trash` (Promotions or Social junk only) `Inbox` (left for the sweep); old rows also `Review` `Housing` `Wedding` `Reading` |
| `norns_alerts_mail_decisions.verdict` | `spam` `not_spam`, his answer on the sheet (or a Spam tap), with `verdict_at` |
| `norns_alerts_mail_decisions.topic` | `Jobs` `Money` `People` `Save` `Deliveries` `Inbox`: on Requires Action, the label it would otherwise get; on Junk, where Not spam files it |
| `norns_alerts_mail_decisions.check_status`, `check_label` | Mail Check (2026-11-24): `ok` or `wrong`, his answer on the card; `check_label` is the label it should have (`Requires Action` `Jobs` `Money` `People` `Save` `Deliveries` `Coupons` `Family` `Digest` `Spam` `Inbox`), `check_note` his note (500 characters), `checked_at` |
| `norns_alerts_mail_decisions.decided_by` | `rule` `haiku` `none` `sweep` |
| `norns_mail_rules.push`, `norns_alerts_mail_decisions.push` | `push` `highlight` `quiet` |
| `norns_mail_rules.kind` | `sender` `domain` `subject` |
| `norns_mail_rules.source` | `seed` `learned` `taught` |
| `norns_alerts_mail_decisions.mode`, `norns_mail_watch.mode` | `shadow` `live` |
| `norns_alerts_job_events.kind` | `application` `rejection` `interview` |
| `norns_alerts_todos.list` | `todo` `requires_action` `backlog` |
| `norns_alerts_todos.kind` | `mail` **`draft`** `no_time` `bill` `interview` `subscription` `event_added` `invite` `double_booking` — and NULL exactly when `list` is `todo` or `backlog` |
| `norns_alerts_todos.item_key` | required on every `requires_action` row, unique across the table. Since 2026-10-29 the sweep keys mail items on the message (`mail:<message id>`), the mail watch on `watch:<message id>`. Since 2026-11-09 live extraction uses `<kind>:<message id>` and `event?:<message id>:<n>` (an event it did not add), events it made `event:<queue key>`, the hourly calendar check `invite:<iCalUID>:<start ms>` and `clash:<key>:<key>` |
| `norns_alerts_todos.source` | `sweep` `watch` `duet` (since 2026-11-19, rows Duet writes), or NULL (rows before 2026-10-29, and To Do rows from a chat) |
| `norns_balance_transactions.category` | `dining` `grocery` `shopping` `utility` `gas` `travel` `transfer` `income` — or NULL, which the page shows as "uncategorized". `fee` went on 2026-09-19: account and membership costs are `utility` |
| `norns_balance_transactions.external_id` | unique, prefixed by where the row came from: `simplefin:` `csv:` `manual:`. The `source` column was dropped 2026-10-05; `accountant_prune_pending` reads the prefix |
| `norns_balance_merchant_categories.category` | the same eight. No NULL — the map cannot hold "no category" |
| `norns_balance_merchant_categories.subscription` | `yes` (confirmed: always on the Subscriptions card, from one charge, any amount or category) `no` (dismissed: never) or NULL (the detector decides). Set by `page_subscription_set` (2026-11-24) |
| `norns_balance_accounts.kind` | `checking` `savings` `credit` `investment` `other` |
| `norns_balance_accounts.owner` | `me` `joint` `sam` |
| `norns_balance_accounts.network` | `visa` `mastercard` `amex` `discover`, or NULL |
| `norns_alerts_settlements.status` | the enum `accountant_settlement_status`: `ask` `new` `ongoing` `done` `skipped`, in that order. The sweep writes only `ask` and `new`; the page sends `ongoing`, `done` and `skipped` |
| `norns_alerts_settlement_assets.kind` | `vehicle` `home` `employer` `insurance` `device` `service` `school` `other` — `service` is a carrier, provider or online account; `service` and `school` since 2026-09-25 |
| `norns_balance_tracker_groups.direction` | `out` `in` — `in` is Money In: Gifts, Lodging Payment (guests' lodging deposits; was Reservations), Grandma. |
| `norns_money_orders.status` | `waiting` `matched` `expired` — the sweep writes rows as `waiting`; only `accountant_match_orders()` moves them |
| `norns_money_orders.name` | 1–80 characters, the same limit `page_rename` keeps |
| `norns_money_rules.scope` | `category` `name` `wedding` `transfer` `other` |

`drafted` and `Alex`/`Sam` are the three most likely to be got wrong:
one reads like a noun where the column wants a past tense, and the other two are
case-sensitive where nothing else is. The mail log's `drafted` and the to-do
list's `draft` name the same draft from two sides.

## Rules that are not written in the columns

Things the schema implies but does not enforce. Each was learned by getting
it wrong; each lives here rather than in a migration comment because this is the
file people actually open.

**Every table is named `norns_<section>_<thing>`.** The sections are `alerts`,
`balance`, `wallet`, `app`, `mail`, `money`, `run` and `wedding`. A section says
what the data is about, not which skill works on it, so skills can merge or split
without a table being renamed. `norns_run_logs` is where every scheduled job
writes its run. The names before 2026-11-17 remain as temporary aliases (views
with `security_invoker` on) until the skills have moved over.

**`accountant_clean_name()` strips `[0-9#*]` before storing.** So a
`raw_pattern` in `norns_balance_merchant_aliases` containing a digit, `*` or `#`
can never match anything, and it fails silently — the alias just sits there
doing nothing forever. It matches the bank's own text, not the cleaned name the
page shows, which is why `norns_balance_transactions.raw_description` exists
(2026-09-21) and why `accountant_alias_pattern()` builds patterns from it: the
first run of letters in the descriptor, past any payment processor. Take the
first run, never the longest — the longest is often the city and state, and a
pattern of `portland or` swallows every Portland merchant.

**`norns_balance_transactions` is written only through `accountant_ingest(jsonb)`.**
Never insert directly. Dedupe is on `external_id`, which is what makes
overlapping SimpleFIN windows free.

**Money in is income unless the merchant map calls it a transfer.** `accountant_ingest` files a positive amount whose merchant maps to a spending category (a refund) as `income` (2026-10-06).

**Only posted charges are stored (2026-10-06).** The bank rewrites or drops a
pending charge, which lost every rename, category and tracker link made on one,
so the sweep skips pending charges and `accountant_ingest` ignores any row sent
with `pending: true`. A charge lands a day or two later, once it posts, and is
never rewritten by a re-pull. There is no `pending` column.

There is no staleness check any more. A flat threshold flagged five of eight
accounts on its first run and a per-account one still fired on cards that were
simply not being used; a warning that goes off on ordinary behaviour is one
nobody reads. A genuinely broken bank connection still arrives on its own, in
SimpleFIN's `errlist`.

## Tables

Row counts are from 2026-09-09 and only indicate scale.

### norns_run_logs — the run log every scheduled job writes

| Table | Rows | Columns |
|---|---|---|
| `norns_run_logs` | 81 (2026-09-19) | id, job, started_at, finished_at, status, counts jsonb, summary jsonb, error |

One row per run of the email sweep (`email_sweep`) and the bank feed
(`bank_feed`). The page's Requires Action problems read the latest of each, and
its "Synced" line reads the latest bank run that saw rows. The bank feed's
`counts` holds `accounts_seen`, `txns_seen`, `rows_inserted` and
`rows_skipped` (runs before 2026-10-06 also have `pending_dropped`); its errors are joined into `error`. The sweep's
`summary.failures` is a list of short strings the page shows as "finished with
problems". A dry run of the bank feed logs nothing.

It merged `engine_phase_runs` and `accountant_phase_runs` on 2026-09-19. Sweep
rows kept their ids, so `norns_mail_log.run_id` still points at them; the
legacy phases and the bank feed's dry runs were not carried over.

### norns_app_settings — numbers set from the page

| Table | Rows | Columns |
|---|---|---|
| `norns_app_settings` | 0 (2026-09-28) | key text pk, value jsonb, updated_at |

Written only by `page_setting_set`. `key` is one of `heat_day` (the Spending
card's day budget, where grey turns to yellow) and `heat_top` (the day total
where the colour reaches deep red), each a number from 1 to 99999, or
`canada_target_cad` (since 2026-10-16: the Wallet page's Canada fund target in
Canadian dollars, 1 to 99999999). A missing row means the page's default: the
`#budget` figures, or no Canada target.

### norns_app_cards: the card list, headed by the master artifact

| Table | Rows | Columns |
|---|---|---|
| `norns_app_cards` | 21 (2026-11-11) | id text pk, kind (`card`/`sheet`), status (`live`/`planned`), page (`history`/`now`/`ahead`), sort int, type, version, title, blurb, source, template, updated_at |

The Master List of Cards artifact is the main source for the cards and their
iterations: it decides which cards exist, their names, blurbs, page and
versions, and which are still to come; `tools/cards-manifest.mjs` reads its
headers and `engine_cards_set(p_cards jsonb)` replaces the whole list (callable
only by the connector, never the page). The page reads it with `page_cards()`
(`authenticated` only) in `cards.js`. A `sort` below zero is kept so saved
layouts still draw but is not offered in the gallery. `template` is reserved for
markup sent from the artifact and is not used yet.

### norns_app_users: who may use Norns

| Table | Rows | Columns |
|---|---|---|
| `norns_app_users` | 1 (2026-11-18) | user_id uuid pk references auth.users |

Having a row here is what grants access. A login without one is treated as signed
out by every `page_*` function, through `norns_require_user()`.

These tables carry `user_id uuid not null`: `norns_balance_accounts`,
`norns_balance_transactions`, `norns_balance_credits`,
`norns_balance_merchant_aliases`, `norns_balance_merchant_categories`,
`norns_balance_trackers`, `norns_alerts_todos` and `norns_app_settings`. Its default,
`norns_row_owner()`, is the signed-in user, or for a sweep or skill the project's
only user. With more than one user, a sweep's insert fails unless it names
`user_id`. Item, link, group and balance history rows belong to their parent's
user. The mail, run, settlement, money and wedding tables have no owner column and
are Private's alone, so they must not be copied to Shared as they are.

Each owned table has a unique key that includes `user_id`. Its older single-column
key stays on Private until the skills and sweeps stop naming it, and must be left
out on Shared.

### The friends' database (Shared)

The friends' site uses the Shared project, which has its own smaller set of Norns
tables: no mail, run, settlement, money, tracker or wedding tables, and keys that
always include `user_id`. Anyone can create an account there, but an account has no
access until the owner approves it. `norns_app_users` adds `is_owner` on Shared.
`page_me` is the only function a waiting account can call, and `page_admin_pending`,
`page_admin_approve` and `page_admin_decline` are the owner's alone.
`norns_balance_merchant_defaults` holds starter rules for national chains, and none
of Private's merchant names are copied there. `norns_bank_links` points each user at
their SimpleFIN access URL in Vault, which only the `norns-bank` edge function reads.
The `norns-bank-sync` cron job syncs linked banks four times a day.

### norns_app_layouts: each user's pages and cards

| Table | Rows | Columns |
|---|---|---|
| `norns_app_layouts` | 0 (2026-10-30) | user_id uuid pk references auth.users on delete cascade, layout jsonb, updated_at |

One row per signed-in user who has changed their layout; no row
means the page's default layout. `layout` is `{v, pages:[{id, name, kind?,
slots:[{id, w:[{id, t, s?}]}]}]}`, where `t` is a card version id such as
`alerts.todo` (README, The page). Written only by `page_layout_set`, which
checks it is an object with a `pages` array and under 64 KB; the page cleans
anything else it holds when it reads it.

### norns_mail_watch, norns_mail_queue, norns_app_push_subs: the mail watch

| Table | Rows | Columns |
|---|---|---|
| `norns_mail_watch` | 1 (2026-10-29) | id smallint pk = 1, after_ts bigint, last_ok, last_error, last_counts jsonb, alert_domains text[], self_addresses text[], vapid_public, mode, api_cap_usd, learned_at, extract_mode, calendar_checks, housekeeping jsonb |
| `norns_mail_actions` | 0 (2026-11-09) | id, kind, key unique, payload jsonb, msg_id, thread_id, file_to, created_at, applied_at, tries, error, result jsonb |
| `norns_mail_queue` | 0 (2026-10-29) | id, gmail_thread_id, add_labels text[], remove_labels text[], trash, spam (2026-11-11: to Gmail Spam, with the hidden label Was spam), todo_id → norns_alerts_todos (set null), created_at, applied_at, tries, error |
| `norns_app_push_subs` | 0 (2026-10-29) | endpoint pk, p256dh, auth, user_id, created_at, last_ok |

Added 2026-10-29 for the Apps Script in the hub Gmail (README, The mail
watch). RLS is on and anon and authenticated hold no grants: everything goes
through functions. `norns_mail_watch` is one row: where the script's last
read ended, its health, and the two lists its rules use, editable here:
`alert_domains` (senders whose request is urgent: rentals, job portals) and
`self_addresses` (his own, never raised). `norns_mail_queue` is Gmail work for
the script: label names by their full Gmail name, with `INBOX` meaning move to
or out of the inbox. A row with `todo_id` clears that Requires Action item once
done; a row that fails 5 times stops being sent. Applied rows go after 30 days
(`engine_prune()`). `norns_app_push_subs` is one row per phone, written by
`page_push_subscribe`; a push service answering 404 or 410 deletes it.

Vault holds `mail_watch_key` (the script's key) and `vapid_private` (the push
signing key, made by the edge function itself). pg_cron's `mail-notes` and
`mail-extract` jobs read `mail_watch_key` from Vault to call the same function.

`norns_mail_actions` (2026-11-09) is calendar events for the script to make:
`payload` is `{title, calendar, start, end, location}` with times in UTC. The
script tags each event with its `key`, so one is never made twice, and reports
the event id back; that writes an `event_added` row. 5 failures and it stops
being sent; applied rows go after 30 days. `last_counts` gained `ms` (how long
the run took), `events`, `gone` and `calendar`; `housekeeping` is the last
`norns_housekeeping()` result.

### norns_mail_rules, norns_alerts_mail_decisions, norns_run_api_usage: mail sorting

| Table | Rows | Columns |
|---|---|---|
| `norns_mail_rules` | 123 (2026-10-31) | id, kind, pattern, label, push, judge, trash_after_days, unsubscribe, source, hits, last_hit, note, created_at; unique (kind, pattern) |
| `norns_alerts_mail_decisions` | 0 (2026-10-31) | msg_id pk, thread_id, sender, sender_name, subject, rule_id → norns_mail_rules (set null), label, push, highlight, decided_by, mode, applied_at, dismissed_at, created_at |
| `norns_run_api_usage` | 0 (2026-10-31) | id, at, model, input_tokens, output_tokens, cost_usd, msg_id, purpose |
| `norns_mail_extractions` | 0 (2026-11-09) | msg_id pk, thread_id, sender, sender_name, subject, body (cleaned, at most 4,000 characters; blanked after 14 days), sent_at, auth, label, known_sender, status, tries, claimed_at, error, result jsonb, problems jsonb, mode, created_at, done_at |

Added 2026-10-31 (README, Mail sorting). RLS on, no grants: only the
`mail-watch` edge function writes, through `engine_watch_decide()` (the rule
pass) and `engine_watch_record()` (model results, spend, learned rules). A rule
matches by exact sender, then domain or any subdomain of it, then subject
regex. `judge` sends matching mail to the model anyway, for its push level and
highlight. A rule the model learns skips the model only when it is one sender
filed to Money; every other learned rule keeps `judge` on,
so a known sender can still push. `norns_mail_watch` gained `mode` (`shadow` records decisions only;
`live` lets the script file by them), `api_cap_usd` (2.00: past it, no model
calls until the next month, Pacific) and `learned_at`. Once a day
`engine_watch_pull()` runs `engine_mail_learn_from_sweep()`, which turns senders
the 10am sweep filed the same way at least twice into rules and drops
decisions after 90 days. `norns_mail_rules` was seeded from
`norns_mail_blocklist` and `alert_domains`, which it is meant to replace.
Vault's `anthropic_api_key` is read only by `engine_anthropic_key()`.

`norns_mail_extractions` (2026-11-09) is mail filed outside Junk, Spam and Trash,
queued by `engine_extract_enqueue()` while `extract_mode` is not `off`, read by
the `mail-extract` cron job (`engine_extract_claim()` hands out up to 25 for 15
minutes, 3 tries), and answered by `engine_extract_record()`. `result` is the
checked answer: `{todos, events, orders, job_events, class_action}`;
`problems` names what the checks dropped. In `live` mode
`engine_extract_apply()` writes it; in `shadow` nothing is written and
`engine_extract_parity(days)` compares it with what the 10am sweep wrote.
`known_sender` is a seed or taught rule, or a learned one over 14 days old.
Pending rows expire after 3 days; rows go after 90.
`engine_mail_settle_rules()` turns `judge` off on a sender rule for Trash or
Reading whose last 5 model calls agreed with it and stayed quiet; since
2026-11-11 there are no such rules, so it finds nothing.

**The Spam check (2026-11-11).** Nothing is trashed on its own. A `Junk`
decision (the sorter's, or the 10am sweep's through `sweep_finish` `suspects`)
waits under the Gmail label Spam check until he answers on the page:
Since 2026-12-07 (`2026-12-07-junk-moves.sql`) this paragraph's waiting and the Spam check sheet are history: the `junk_file` trigger queues each live Junk decision to the Gmail label `Junk`, `queue_labels` strips `Requires Action` (not a Gmail label) from queued moves, approving moves nothing, and a correction can target `Junk` and `Trash` too.

Mail Check (2026-11-24, `2026-11-24-mail-check.sql`): `page_mailcheck()` lists the last 7 days of sorted mail not yet approved (100 at most), `page_mailcheck_ok(ids)` approves the unflagged ids on screen, `page_mailcheck_flag(id, label, note)` records a correction and, through `engine_mailcheck_apply` (2026-11-30, `2026-11-30-mail-check-apply.sql`), queues the Gmail fix: the chosen label added, the old label and the inbox dropped, Spam to Gmail Spam, Inbox back to the inbox. Approved and corrected rows both leave the list; the corrections stay in `norns_mail_check_log` for Claude to read.

`norns_mail_check_log` (2026-11-24, `2026-11-24-mail-check-log.sql`) keeps what each Mail Check Save recorded, for tuning the mail sort: msg_id pk, sender, sender_name, subject, body (first 500 characters when read), applied_label, decided_by, rule_kind, rule_pattern, verdict (`ok` `wrong`), correct_label (null = not sure), note, mail_at, saved_at. One row per message; saving again replaces it and Clear removes a correction. It is not pruned, unlike the decisions it copies from (90 days). RLS on, no grants. `engine_mail_check_report()` (connector only) returns accuracy by applied label and decider, and every correction with its message.

`page_spam_list()` lists the unanswered ones, `page_spam_verdict(ids, verdict)`
records `spam` (queue a move to Gmail Spam; `engine_spam_learn(sender)` makes a
Spam sender rule unless that sender sent mail he kept in the last 90 days) or
`not_spam` (file it to its `topic`, drop any Spam rule). The last 30 answers go
to the model as examples (`engine_watch_decide` `examples`). Mail he moves out
of Gmail Spam is reported by the watch (hidden label Was spam) to
`engine_watch_unspam(p)`, which drops the sender's Spam rule and files it.
The page functions are for `authenticated`; the engine ones `service_role` only.

### norns_balance_tracker*: what a bank row is for, outside the accountant

| Table | Rows | Columns |
|---|---|---|
| `norns_balance_trackers` | 1 (2026-10-06) | id smallint, name unique, details, sort_order |
| `norns_balance_tracker_groups` | 21 (2026-10-06) | id, tracker_id, name, details, sort_order, direction |
| `norns_balance_tracker_links` | 76 (2026-10-06) | txn_id → norns_balance_transactions (cascade), tracker_id, group_id, pk (txn_id, tracker_id) |

A tracker is anything that follows some of the bank rows for its own page:
today only Wedding. `norns_balance_transactions` holds only what the bank knows;
a link says one posted row belongs to a tracker and which of its groups (the
drop-downs on the tracker's page) it sits in. A row can be in several trackers,
one link each. Name, amount, date and category are always read from the bank
row, so a rename or recategorization shows in every tracker with nothing to
sync, and deleting the link takes the row out of that tracker. A link with no
group shows under the tracker's catch-all (Wedding: `Other wedding costs`,
group 20). Links are per charge, never per merchant, so no map carries them.
Renamed from `tags` and `tag_groups` on 2026-10-06; the links replaced
`norns_balance_transactions.tag_id` and `group_id`.

### To Do, job events and the mail log: owned by the secretary skill

| Table | Rows | Columns |
|---|---|---|
| `norns_alerts_todos` | 8 (2026-09-19) | id, list, kind, text, detail, item_key, gmail_thread_id, gmail_draft_id, calendar_event_id, file_to, created_at, done_at, cleared_at, source, due_at, verdict, note, note_claimed_at, note_processed_at, note_result jsonb (2026-11-09: the notes worker; a note he changes waits again) |
| `norns_mail_log` | 208 | id, run_id, gmail_thread_id, action, label, subject_snippet, acted_at, note |
| `norns_mail_blocklist` | 40 | sender_email, trash_dates date[], status, blocked_date, updated_at |
| `norns_alerts_job_events` | 61 | id, gmail_thread_id, kind, company, role, occurred_at, note, created_at |

**`norns_alerts_todos` is both lists on the Alerts page.** `list = 'todo'` is
Alex's own, added on the page; `list = 'requires_action'` is raised by the
sweep, or by the secretary skill when he asks in a chat. `list = 'backlog'` is
To Do he has parked: behind a Backlog tab on the To Do card, and left out of the
counts and the badge. Claude moves rows there, never the page. A tap on the page sets
`done_at`; the next sweep acts on it and sets `cleared_at`, and only rows with
no `cleared_at` are shown. `file_to` is where the row's email goes when it
clears: a full Gmail label name, `Save`, `Spam` (`Trash` on rows before
2026-11-11, which means Spam too), or null to leave it. The page may set
it only to `Save` or `Spam`, only on `mail` and `draft`
rows. `verdict` (`spam`, `quiet` (the Ignore button), `important`) and `note` (free text, 500 max) are
his feedback on a crossed-off row, set by `page_todo_feedback()`: a verdict
also teaches the sorter (spam: the decision gets `verdict = 'spam'` and
`engine_spam_learn` may make the sender a Spam rule; quiet: a judged Save rule,
no push; important: Requires Action, push) and spam sets `file_to = 'Spam'`. The `note` is for Claude: the 10am sweep reads notes on
done rows and does what they ask (calendar event, session, a rule) before
clearing them. Cleared rows are kept 90 days so the unique `item_key` stops the sweep
raising the same thing twice. It replaced `page_todos`, `page_dismissals` and
`engine_calendar_intents` on 2026-09-19.

`norns_mail_log` is the sweep's record of what it did to each thread — a
thing done by hand in Gmail or in a chat is not in it. Its `label` is the label
name at the time: rows before 2026-09-18 carry the old names (`Needs Response`,
`Flagged for Review`, `Jobs`, `Bills`, `Newsletters`, `Money In`, `Money Out`).

`norns_alerts_job_events` is one row per thing the job mail says happened, and the
page counts it all-time. It is unique on `(gmail_thread_id, kind,
coalesce(role, ''))` — role is in the key because one confirmation thread can
cover two applications. `engine_prune()` does not touch it: a 90-day trim
would quietly shrink an all-time count.

### Money tables: owned by the SimpleFIN function and the accountant skill

| Table | Rows | Columns |
|---|---|---|
| `norns_balance_transactions` | 3,795 (2026-10-06) | id, account_id, date, amount numeric(12,2), description, category, external_id, raw_description |
| `norns_balance_transaction_items` | 35 (2026-10-12) | id, txn_id → norns_balance_transactions (cascade), name, amount numeric (null until priced), category, tracker_id, group_id, created_at |
| `norns_money_orders` | 0 (2026-10-15) | id, merchant, name (1–80), total numeric(12,2) signed like the charge, ordered_on, items jsonb `[{name, price}]`, order_ref, gmail_thread_id, status, txn_ids bigint[], matched_at, created_at |
| `norns_money_rules` | 8 (2026-10-06) | id, rule, scope, example_txn_id, added_on |
| `norns_money_review_log` | 17 (2026-10-06) | id, txn_id, note, change, applied_on |
| `norns_balance_accounts` | 18 (2026-10-16) | id, name, kind, active, created_at, annual_fee_usd, notes, owner, network, rewards_currency, choice_category, benefits_reviewed_on, last4, simplefin_account_id, bank, balance numeric(14,2), balance_as_of, payment_due_day smallint, statement_close_day smallint |
| `norns_balance_merchant_aliases` | 714 | raw_pattern, clean_name |
| `norns_balance_merchant_categories` | 642 | clean_name, category |
| `norns_balance_credits` | 14 (2026-09-25) | id, card, name, amount, amount_december, period, match, sort_order, claimed, claimed_cycle, claimed_as_of, icon_domain, remind, expected_day |
| `norns_money_perks` | 7 (2026-09-15) | id, account_id, program, status_tier, enrollment_status, enrolled_on, reenroll_deadline, notes, … |

`amount` is signed: negative out, positive in, on credit and debit alike. Never
re-derive the sign or take an absolute value.

A wedding cost is a row with a Wedding link in `norns_balance_tracker_links`. Since
2026-11-29 the Balance page no longer sets those apart: a wedding charge counts
under its own category like any other.

A charge that holds several things is broken down in
`norns_balance_transaction_items`; the bank row is never split or deleted, because
a deleted SimpleFIN row comes back on the next sweep. A priced item is carved
out of the charge and carries its own tracker tag; whatever is left follows the
charge's own link. The view `norns_balance_tracked_parts` returns one line per
priced, tagged item plus the unitemized rest of every linked charge.

**`norns_money_orders`** (since 2026-10-15) holds the orders and receipts the
email sweep read out of his mail, so a bare bank charge (`Amazon`, `Uber Eats`)
can be told apart. `accountant_match_orders()`, called by `sweep_finish()` every
run, renames the charges an order matches to its `name` and adds its items to
`norns_balance_transaction_items`. `status` is `waiting` `matched` `expired`; one
row per merchant, order (`order_ref`, else the thread) and total, so a re-run
adds nothing.

**`norns_money_rules`** holds Alex's standing guidelines for curating
transactions, learned from his review notes (money in is income unless a
matched transfer, how lodging payments are named, and so on); read it before
renaming, categorizing or linking. A fix for one merchant goes in the merchant
maps instead, where the sweep applies it for free. **`norns_money_review_log`**
is one row per review note and what it changed, kept as precedent.

`norns_balance_accounts` also carries the accountant skill's card notes, none of
which the page or any function reads: `rewards_currency` (`cash`, `ur`, `mr`),
`choice_category` (the one card with a pickable bonus category),
`benefits_reviewed_on` (when the skill last read the issuer's benefits), and
free-text `notes`, where a closed account says it is closed. `payment_due_day` and
`statement_close_day` (since 2026-11-27, day of month, credit cards only, filled by hand
from the issuer's app) say when the card's payment is due and its statement closes. `balance` and
`balance_as_of` (since 2026-10-16) are the bank's last reported balance, written
by the SimpleFIN sweep on every run; credit cards are negative. `page_wallet_data()` (a security-definer function that
refuses anyone without a session) returns the active accounts that have a
balance as `{accounts, canada_target}`; no page calls it since the Canada fund
and Accounts card left Wallet on 2026-10-30.

**`norns_wallet_balance_history`** (account_id, as_of date, balance, available,
fetched_at; pk account_id + as_of) holds one balance per account per Pacific
day, upserted by the same sweep, so the day's last run wins. It began as the
Monarch trial's table (three days, Sep 26-28) and runs daily from 2026-10-16.
The Wallet page's Net Worth card reads it through `page_monarch_data()`, which returns
`{accounts, balances}` with up to 400 days of rows; a day with no row for an
account carries its last balance forward.

`norns_balance_credits` holds the statement credits the page's Credits card draws,
and `norns_money_perks` the benefits with a status but no dollar figure
(`enrollment_status` is `not_enrolled` `pending` `enrolled`). Both are filled by
the accountant skill from the issuer's own site; the page only reads them.

`norns_balance_credits.period` is `monthly` `quarterly` `semiannual` `annual`. A
statement credit counts toward the first row, by `sort_order`, on the same card
whose `match` appears in its description — which is why Gold's Resy sits above
Dining. `amount_december` is set only where December pays more.
Uber Cash is one row, `uber-cash`, for both cards: they load one Uber balance
that expires on one day, so it is recorded as the combined amount used, read
off the Uber app.

**`claimed` is what the issuer's site reported received in `claimed_cycle`**,
written as the page writes a cycle: `YYYY-MM` monthly, `YYYY-Qn` quarterly,
`YYYY-Hn` semiannual, `YYYY` annual. The page shows the larger of `claimed` and
the postings it matched — the larger, not the sum, because the site's figure
already counts the postings. A cycle that has rolled empties the credit on its
own. `claimed_as_of` is the day it was read, and doubles as the fallback when
`claimed_cycle` does not parse. `icon_domain` names the icon in `app/icons`.
`remind` false keeps a credit off the expiring-credit nudge on Alerts while it
stays on the Credits card. `expected_day` (1-31, nullable) marks a credit that
pays itself on about that day of the month: the nudge fires only once the day
has passed with no matching posting in the cycle. Digital Entertainment (Disney+
posts the 22nd, the credit the 23rd) uses `expected_day = 23` (2026-10-18).

Nothing on the page writes either table: a tap used to mark a credit used, which
was a claim the page had no way to check (2026-09-15).

**`norns_alerts_settlements`** (id, title, claim_url unique, source_url, deadline,
payout, proof_required, evidence, claim_id, gmail_thread_id, asks_about,
status, status_at, found_on, notes) holds class action settlements he likely
qualifies for, and **`norns_alerts_settlement_assets`** (id, name, kind, owned, notes,
updated_at; unique on kind and name) what they are matched against — things he
owns or has owned, `owned = false` once sold or left. Both since 2026-09-25.
The `settlements` skill writes settlements (from notices mail-extract flags,
listed in `duet_brief()`, and from searches he asks for), and `evidence` is required: a row says why
he qualifies or it is not written. `done` and `skipped` rows are kept for good
so the same settlement is never raised twice. An `ask` row answered "I have
it" on the page adds `asks_about` to the assets as `kind = 'other'`.

### wedding_*: dropped 2026-11-29

The wedding is over and the books are closed. All twelve `wedding_*` tables
(`wedding_transactions`, `wedding_guests`, `wedding_beds`, `wedding_vendors`,
`wedding_documents`, `wedding_settings`, `wedding_page_text`,
`wedding_checklist`, `wedding_decor_events`, `wedding_decor`,
`wedding_shopping`, `wedding_unsorted_notes`) and `page_wedding_data()` were
dropped. Their rows are kept in the wedding site repo as
`data/wedding-tables.json`, and its Costs tab serves the frozen
`costs-data.json`. Wedding money that moved through a bank stays where it was:
`norns_balance_transactions` with a Wedding link in `norns_balance_tracker_links`
(157 links) and its group.

## Views, functions, jobs

**Views** — `norns_balance_ledger`, `norns_balance_monthly`, `norns_balance_uncategorized`,
`norns_balance_account_watermarks`. `norns_balance_monthly` excludes `transfer` from
spend totals.

**Functions**

- `accountant_ingest(jsonb)` — the only way rows enter `norns_balance_transactions`.
  Never insert directly. Skips a row sent with `pending: true`, and never
  rewrites a row it already has.
- `accountant_alias_pattern(text)` — the merchant part of a bank descriptor:
  the first run of letters at least 5 long, skipping a payment processor's own
  name. `page_rename` uses it to write an alias that can actually match.
- `accountant_clean_name(text)` — with no alias match, returns `initcap()` of the
  text with `[0-9#*]` stripped. **A `raw_pattern` containing a digit, `*` or `#`
  can therefore never match anything, and it fails silently.** Strip them before
  writing an alias.
- `accountant_match_orders()` — names bare charges from `norns_money_orders`.
  A waiting order matches charges whose description is still exactly the
  merchant's bare name, dated 3 days before the order to 30 after: one charge
  of the whole total, else the one set of two or three that adds up to it (two
  sets leave it waiting). It writes the order's name onto them and, for two or
  more items, adds the items, priced only when one charge holds the whole order
  and every price is known (shipping and tax spread in proportion, the rounding
  cent on the largest, as `norns_money_rules` 16 says). It never sets a category
  or a tracker link. Orders unmatched after 45 days expire. `service_role`
  only.
- `accountant_feed_key_ok(text)` — true only for the Vault secret
  `bank_feed_key`. The bank-feed edge function calls it first and refuses any
  request that fails it. `service_role` only.
- `engine_prune()` — the sweep's retention step: trims `norns_run_logs`,
  `norns_mail_log` and cleared `norns_alerts_todos` rows past 90 days and
  reports the database size. Touches no `accountant_` table. `service_role`
  only.
- `norns_housekeeping()` (2026-11-09) — daily from pg_cron (`norns-housekeeping`,
  13:23 UTC): `accountant_match_orders()`, `engine_prune()` (which now also
  blanks extraction bodies after 14 days and drops applied event queue rows
  after 30), `engine_mail_learn_from_sweep()`, `engine_mail_settle_rules()`,
  expires stale extractions, and clears To Do rows crossed off over 12 hours
  ago. Each part runs on its own; the result is in
  `norns_mail_watch.housekeeping`. Not callable from the API.
- `engine_notes_claim(int)`, `engine_note_done(jsonb)` (2026-11-09) — the notes
  worker's two calls (`mail-notes` cron job, every 10 minutes, and only when a
  note waits). A note is claimed for 15 minutes, done once, retried 3 times,
  and on failure left as an "Ask Claude: …" To Do. `service_role` only.
- `engine_extract_enqueue`, `engine_extract_claim`, `engine_extract_record`,
  `engine_extract_apply`, `engine_extract_parity` (2026-11-09) — arrival-time
  extraction (above, under mail sorting). `service_role` only.
- `engine_calendar_sync(jsonb)` (2026-11-09) — the watch's hourly calendar
  result, called from `engine_watch_push()` only while `calendar_checks` is on.
- `sweep_start()` — the email sweep's first call: opens its `norns_run_logs` row,
  clears crossed-off To Do and Backlog rows, and returns the open Requires
  Action rows, recent job events and every settlement's title,
  link and thread, and (2026-11-09) `calendar_checks` and `extract_mode`, so
  the prompt skips what has moved. `service_role` only.
- `sweep_finish(run_id bigint, p jsonb)` — the email sweep's last call: writes
  the run's mail log, Requires Action rows, cleared ids, job events,
  Spam check suspects (2026-11-11; strikes and the blocklist went then) and orders one row at a time (a bad row is named in
  `failures`, the rest still land), runs `accountant_match_orders()` and
  `engine_prune()`, and closes the run row. Since 2026-10-29 it also queues
  the run's `actions` in `norns_mail_queue`, writes `due_at` and
  `source = 'sweep'`, and turns an open mail watch row for the same thread
  into the sweep's row instead of adding a second.
  `service_role` only.
- `engine_watch_key_ok(text)` - true only for the Vault secret
  `mail_watch_key`; the `mail-watch` edge function refuses any request that
  fails it. `service_role` only.
- `engine_watch_pull()` - queues the filing of every crossed-off Requires
  Action item (clearing at once those with no email), and returns the queued
  Gmail work, the blocked senders and the rules' lists. `service_role` only.
- `engine_watch_push(p jsonb)` - records what the script did (a done queue row
  clears its item) and raises each urgent message as a `watch:<message id>`
  row; returns the rows new this call (with message id and reason, for the
  edge function to pick which push) and the open count for the badge.
  `service_role` only.
- `engine_vapid()`, `engine_vapid_set(text, text)` - the push key pair, read
  from and saved once to Vault by the edge function. `service_role` only.
- `page_push_subscribe(p_endpoint, p_p256dh, p_auth)` - saves the phone's push
  subscription. Signed-in users only.

The page's functions, all `security definer`, all raising `42501` when there is no
signed-in user, and executable by `authenticated` only — Postgres and Supabase
grant new functions to `PUBLIC` and `anon` by default, so every new one needs
the revoke:

- `page_data()`: everything the page draws, as one JSON object:
  `transactions`, `accounts`, `sub_flags` (merchant name to `yes` or `no`), `synced`, `jobs`, `todos`, `backlog` and `actions` (the three lists in `norns_alerts_todos`,
  uncleared rows only), `credit_postings` (Amex statement credits this year,
  matched on `norns_balance_accounts.bank = 'AmEx'`), `credits`, `push_key` (the
  public half of the push key pair), and `problems` (worked out on every load
  from `norns_run_logs` and, for the mail watch, `norns_mail_watch`). `actions`
  carry `due` and `watch` and come deadline first. Charges with no category are
  not a problem row: the page lists the settled ones from `transactions`.
- `page_rename(p_txn_id, p_name, p_category, p_whole_merchant)` — renames one
  charge, or every charge with the same description and writes the alias and
  category maps. The name is 1–80 characters; a null `p_whole_merchant` means
  this charge only. The category is checked by the table's constraint.
- `page_subscription_set(p_name, p_value)` — sets the merchant's `subscription` flag
  (`yes`, `no`, or null to clear). A merchant with no row in the category map gets
  one, filed under the category most of its charges carry; none categorized is an error.
- `page_todo_add(p_text)` — adds a to-do of 1–200 characters and returns its id.
- `page_todo_set(p_id, p_done, p_file_to)` — crosses an item on either list off,
  or back on, and on a `mail` or `draft` row records `Save` or `Spam`.
- `page_settlement_set(p_id, p_status)` — sets a settlement's status and
  `status_at`; the cast to `accountant_settlement_status` rejects anything
  else. `ask` to `new` also adds `asks_about` to `norns_alerts_settlement_assets`.
- `page_wedding(p_txn_id, p_wedding)` — adds or removes one charge's Wedding
  link. Never a whole merchant. No page calls it since 2026-11-29.
- `page_setting_set(p_key, p_value jsonb)` — saves one of the page's own
  settings in `norns_app_settings`; a null value deletes it, so the page falls
  back to its default. It checks the value is a number from 1 to 99999; the
  table's constraint checks the key.
- `page_cards()`: the card list (`norns_app_cards`), as one JSON array.
- `engine_cards_set(p_cards jsonb)`: replaces the card list; the connector only.
- `page_layout_get()`: the caller's own row of `norns_app_layouts`, or null.
- `page_layout_set(p_layout jsonb)`: saves the caller's layout, keyed by
  `auth.uid()`; null deletes it, which puts them back on the default.
`page_data()` also returns `settings` (`norns_app_settings` as one key-to-value
object), `settlements` (rows at `ask`, `new` or `ongoing`,
soonest deadline first, past-deadline ones dropped unless filed),
`settlement_statuses`, and a `Settlement` problem for each `new` one closing
within 14 days.

Each checks its own limits rather than trusting the page's, because anyone
signed in can call it directly. Every `security definer` function here sets
`search_path` to `public, pg_temp`, so a temporary table can never stand in for
a real one.

**Scheduled** — the bank feed: `accountant-simplefin-sweep` at
`30 3,7,11,15,19,23 * * *` UTC — every four hours: 12:30am, 4:30am, 8:30am,
12:30pm, 4:30pm and 8:30pm PDT (since 2026-09-17; it was once a night). That is
six SimpleFIN requests a day, under its limit of 24. SimpleFIN refreshes each
bank only once a day at a varying time, so more runs shorten our part of the
wait, not the bank's. It is the only engine job the database runs on its own.

## Not the engine's

Objects in this database that belong to nothing above. Seen 2026-09-28; none is
read by the page, the sweeps or any skill.

- `tmp_raw_transactions` (103 synthetic rows) — test data for the `mentor`
  skill's lesson 2 eval. It is the one table with policies: `SELECT` for
  `anon`, `authenticated` and `sweep_reader`. Drop it once that lesson ships.
  `tmp_clean_transactions` and `tmp_category_map` appeared beside it on
  2026-09-29 with no comment, presumably the same lesson's output; they go
  with it.
- `preview_monarch_balances_page()` and the edge function
  `preview-monarch-balances` — leftovers of the Monarch trial of 2026-09-27.
  Its table became `norns_wallet_balance_history` on 2026-10-16 and the bank
  sweep fills it now, so neither is used: the function still names the old
  table and would fail if called, and nothing schedules the edge function.
  Both can be dropped.

## RLS

Every table has row level security enabled, and no table or view is granted to
`anon` or `authenticated`: a signed-in user reads nothing directly. The page goes
through its `page_*` functions, which check `norns_require_user()` and filter owned
tables by `auth.uid()`. The only policies left are `sam_claude_read`, for the
read-only `sam_claude` database login. The SimpleFIN function writes with the
service role key, which never leaves the server; the skills and the sweep use the
Supabase connector.
