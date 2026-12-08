# Norns

**Live demo:** https://aj-protzel.github.io/norns-showcase/ (live)

A personal tracking system for a two-person household. It watches what arrives
on its own (**bank transactions** and **email**) and shows it on one
phone-friendly app: where the money went, what is worth converting and what the
household is worth, which card credits are about to lapse, which class action
settlements are worth filing, which bills are due, and what still needs a
human.

> **This repository is a feature mirror.** The live system runs privately on
> real accounts. This copy carries the same app, sweeps, schema and database
> functions. Every name, key, project id and row of personal data has been
> taken out, and the app runs on an invented household (Alex and Sam) that is
> built in the browser. Open the live demo or `page/index.html` to try it. Every
> card works: taps, renames, dismissals, bills, the mail check and edit mode
> behave as they do live, and a reload (or Reset the demo in Settings) starts
> over.

## The rule it is built on

> **Schedule only what arrives whether or not you ask.**

Bank transactions and mail arrive on their own, so they get scheduled jobs.
Merchant names, owned items and settlement claims only happen because a person
starts them, so a Claude skill handles each of those in a chat when asked. That
rule took the system from a three-phase pipeline, with a model rebuilding the
page every morning, down to a few small jobs. The bank feed uses no model at
all; the mail jobs use a small model only for senders the rules do not know and
for reading filed mail, under a monthly cap, and only when something is waiting.

```
every 4 hours  simplefin-sweep  loads new transactions and balances                 (no model)
every 5 min    mail-watch       pushes urgent mail, sorts and files new mail         (Haiku for unknown senders)
every 5 min    mail-extract     reads filed mail for to-dos, events, orders, jobs   (Haiku, only when mail waits)
every 10 min   mail-notes       acts on a note left on a crossed-off row             (Haiku, only when one waits)
early morning  housekeeping     order matching, retention, job follow-ups            (no model)
6:30am         digest           emails the morning brief, nothing on a quiet day     (no model)
```

The daily Claude routine that used to read the day's mail (`email-sweep.md`) is
paused and kept for rollback; `mail-extract` does that reading one message at a
time instead.

```mermaid
flowchart LR
  bank[Bank accounts] -->|SimpleFIN, every 4h| fn[Edge function<br/>simplefin-sweep.ts]
  gmail[Gmail] -->|every 5 min| gs[Apps Script<br/>mail-watch.js]
  gs --> mw[Edge function<br/>mail-watch.ts + mail-sort.ts]
  mw -->|unknown senders| haiku[Claude Haiku]
  mw -->|Web Push| phone[Phone]
  mw -->|queue| ex[Edge function<br/>mail-extract.ts]
  ex --> haiku
  fn --> db[(Supabase Postgres)]
  mw --> db
  ex --> db
  db -->|digest| brief[Morning brief<br/>norns-brief.ts]
  chat[Claude chat skills<br/>accountant · secretary · settlements] <--> db
  db -->|"page_data()"| page[Static app<br/>page/]
```

## What the app shows

Pages and cards are the defaults; in edit mode (long press) cards can be
dragged, stacked, moved between pages or added from a gallery, and the layout
is saved per user. Which cards exist, their names and their pages come from one
card list (`page_cards()`), so a card that is listed but not built yet shows as
"Coming" instead of breaking a page.

| Page | Cards |
|---|---|
| **History** (looks back) | **Daily Spending**: a heat map of daily spending against a day budget. **Spend by Category** and **Transactions** for any month, filtered by account, where a charge or a whole merchant can be renamed or recategorized. **Net Worth Over Time**. **Job Applications Tally**. **Subscriptions**: monthly and yearly charges found in the bank rows, with what each costs per month. |
| **Now** (current and needs you) | **Requires Action**: what the mail jobs raised (drafts, failed bills, interviews, invites, job follow-ups) and problems, each fileable in one tap. **To Do** with a Backlog. **Mail Highlights**. **Mail Check**: what the sorter labeled this week, approved in one tap or marked wrong. **Month In, Out and Net**, **Net Worth Today**, **Exchange** timing, **Paycheck** last and next, and **Account Balances**. |
| **Ahead** (deadlines and windows) | **Card Credits** with their cycle, deadline and how much has been used. **Class Action Claims** the household likely qualifies for. **Bills Due**: bills typed in, monthly utility charges found in the bank rows, and bill items from the mail. |
| **Settings** (the gear) | Notifications, password, Usage (free-plan builds and database space left) and **System Health** for the bank feed, the mail watch and mail reading. |

Charges with no category open a **Categorize** sheet, one at a time, when the
app opens.

Live, the app installs to a phone's home screen and badges its icon with the
Requires Action count.

## The hookups

Each connection is in the code, readable end to end. Here each one points at a
placeholder instead of a real account.

| Source | How it connects | File |
|---|---|---|
| **SimpleFIN** (bank feed) | A Supabase edge function on `pg_cron` every four hours. It works in windows set by a watermark, carries pending charges until they settle or are pruned, and records balances for the net-worth trend. No model, no tokens. | `sweeps/simplefin-sweep.ts` |
| **Gmail, every five minutes** | An Apps Script in the inbox runs plain rules (`classify()`) for urgent mail and hands new mail to an edge function. That function files each message by rules first and asks Claude Haiku only about unknown senders, under a monthly cap, then sends Web Push to the phone. Quiet hours hold pushes until morning. | `sweeps/mail-watch.js`, `mail-watch.ts`, `mail-sort.ts`, `webpush.ts` |
| **Filed mail** | A queue that pg_cron works every five minutes. Claude Haiku reads one filed message into a fixed schema (to-dos, calendar events, orders, job events, class action notices), and code checks every value before anything is written. | `sweeps/mail-extract.ts` |
| **Notes on crossed-off rows** | A note typed on a finished Requires Action row is read by Haiku, which picks one action from a fixed menu; the database does it. | `sweeps/mail-notes.ts` |
| **Morning brief** | Each morning the database builds a brief (what needs you, bills due, To Do counts) and the Apps Script emails it as a digest. | `sweeps/norns-brief.ts`, `brief.ts` |
| **Class action notices** | A row is only written when there is evidence the household qualifies, matched against a list of what it owns. | `sweeps/settlement-sweep.md` |
| **Daily routine (paused)** | The old once-a-day Claude routine, kept for rollback. Its judgment comes from the secretary skill, so a scheduled run and a chat cannot disagree. | `sweeps/email-sweep.md` |
| **Supabase** | Postgres with row-level security, no table granted to the browser, and `security definer` functions as the app's only door. | `database/` |
| **The app** | A static site. Live, it signs in and calls `page_data()`. Here, `page/demo-data.js` answers every call with an invented household. | `page/` |

## Design decisions worth reading

- **Token cost is a design constraint.** The app queries the database each time
  it opens, instead of a model re-rendering it every morning. The mail watch
  decides by rules and only pays for a model on senders the rules do not know.
- **A model reads; code decides.** Where a model is asked anything, it is asked
  to read and label, and code turns that into the action.
- **One owner per fact.** A table's prefix names the skill that owns it
  (`accountant_*`, `secretary_*`). Allowed values live in one
  document, `database/SCHEMA.md`, after two bugs in one day came from a value
  list kept in two places.
- **Failures surface where they are read.** A sweep that fails, loads nothing or
  goes quiet shows in System Health, and a failed run is never counted as a
  sync.
- **The page holds no copy of an enum.** Statuses come from `enum_range()` in
  `page_data()`, so renaming a value in the database drops a button rather than
  sending a value the database would reject.
- **Dates are Pacific; the database is UTC.** Every wrong date in the project
  came from something reading a UTC clock as "today", so every query spells out
  the time zone.
- **Push is tested without a phone.** `sweeps/mail-watch.test.mjs` checks the
  Web Push encryption byte for byte against RFC 8291's example and runs the
  urgent-mail rules on sample mail: `node sweeps/mail-watch.test.mjs`.

## What is in here

| Path | What it is |
|---|---|
| `page/` | The app: `index.html` (one template per card), `data.js` (the row store and the one call), `cards.js` (the card list), `layout.js` and `edit.js` (pages, cards and edit mode), then one script per group of cards and `owner-settings.js` for Settings. `demo-data.js` is the invented household, and in this copy `data.js` answers every database call from it. |
| `sweeps/` | The scheduled jobs, their tests, and the instructions the daily routine follows. |
| `database/SCHEMA.md` | Every table, every constrained column and its legal values, and the rules the columns imply but cannot enforce. |
| `database/functions.sql` | Every Postgres function, generated from the live database with `pg_get_functiondef` rather than written by hand. |

## Running it

Open `page/index.html` in a browser, or serve the folder:

```bash
python -m http.server 8765 --directory page
```

## Stack

Supabase (Postgres, edge functions, `pg_cron`, Vault) · SimpleFIN · Google Apps
Script · Web Push · Claude routines, Claude Haiku and skills with Gmail, Google
Calendar and Supabase connectors · plain HTML, CSS and JavaScript, no build step.

## License

MIT. See `LICENSE`.
