<div align="center">

# SplitSync

**Split expenses with friends. Works with no internet. Settles up over UPI.**

An offline-first expense splitter for India — every feature works on a plane,
in a basement restaurant, or anywhere the signal drops.

**[Live demo →](https://splitsync-tau.vercel.app)** · [Source](https://github.com/anujsonii/splitsync)

[Sync engine](#the-sync-engine) · [Tech decisions](#tech-decisions-and-their-tradeoffs) · [Architecture](#architecture)

</div>

---

## Why this exists

Every expense splitter assumes you have a connection. You do not — not in the
basement restaurant where you just split the bill, not on the trek, not on the
flight home when you finally get round to entering four days of receipts.

SplitSync inverts that. The local database is the source of truth; the network
is a background process that nothing ever waits for. You can install it, turn
on aeroplane mode, create a group, add a week of expenses, settle up, and never
see a spinner. When you reconnect, everything merges with what everyone else
did — without losing an edit, and with every device reaching the same answer.

That last clause is the hard part, and most of the engineering below is about
it.

## Screenshots

<!-- Replace these with real captures: 390×844 (iPhone 14 / Pixel 7 viewport). -->

| Groups       | Expense      | Balances     | Scanning a receipt |
| ------------ | ------------ | ------------ | ------------------ |
| _screenshot_ | _screenshot_ | _screenshot_ | _screenshot_       |

<!-- A short GIF of adding an expense offline, then watching it sync, is the
     single most persuasive thing this README could contain. -->

## Features

**Groups and expenses**

- Groups with members who **do not need accounts**. Add "Ravi" as a name; he is
  a first-class member with balances and a payment link, and can claim the
  account later without any of his expenses being rewritten.
- Five split types: equal, exact amounts, percentages, shares, and itemised.
- Live validation that tells you how much is left to allocate.

**Balances and settling up**

- Per-group and overall balances, derived on every render — never stored, so
  sync cannot leave them stale.
- **Debt simplification**: four people owing each other in a circle becomes the
  fewest transfers that clear it.
- **UPI settle-up**: a deep link on mobile, a QR code on desktop. The app is
  explicit that it cannot verify a payment, because UPI gives it no way to.

**Receipt scanning**

- Photograph a bill; on-device OCR reads the items.
- Assign each line to whoever had it. Tax and service charge are split _in
  proportion_ to what each person ordered, not equally.
- Works offline after the first scan.

**The rest**

- Installable PWA, mobile-first, dark mode that follows the system.
- Activity feed across all groups.
- CSV export.
- Indian number formatting throughout: ₹1,23,456.00.

## Running it locally

```bash
git clone https://github.com/<you>/splitsync.git
cd splitsync
npm install
npm run dev
```

That is the whole setup. **No Supabase account is needed** — with no
credentials the app runs entirely locally and every feature except sync works.
The badge reads "On this device", which is the truth rather than an error.

To add sync, follow [`docs/supabase-setup.md`](docs/supabase-setup.md) and put
the two values in `.env`:

```bash
cp .env.example .env
```

### Commands

|                    |                                                           |
| ------------------ | --------------------------------------------------------- |
| `npm run dev`      | Dev server                                                |
| `npm run verify`   | Format, lint, typecheck, unit tests, build — what CI runs |
| `npm test`         | Unit tests (480)                                          |
| `npm run test:e2e` | Playwright, against a production build                    |

## Architecture

```mermaid
flowchart TB
    subgraph browser["Browser"]
        UI["React components"]
        LQ["useLiveQuery"]
        REPO["Repositories<br/><i>the only writers</i>"]
        DEXIE[("IndexedDB<br/><b>source of truth</b>")]
        OUT[("Outbox")]
        ENGINE["Sync engine"]
        OCR["Tesseract<br/><i>Web Worker</i>"]
    end

    subgraph supabase["Supabase (free tier)"]
        OPS[("operations<br/><i>append-only log</i>")]
        ROWS[("Materialised rows")]
        AUTH["Auth"]
    end

    UI -->|"intent"| REPO
    REPO -->|"one transaction"| DEXIE
    REPO -->|"one transaction"| OUT
    DEXIE -->|"reactive"| LQ --> UI
    OCR -.->|"draft items"| UI

    OUT -->|"push, in order"| OPS
    OPS -->|"pull, by cursor"| ENGINE
    ENGINE -->|"field-level merge"| DEXIE
    OPS -->|"trigger"| ROWS
    ROWS -->|"RLS reads these"| OPS
    AUTH -.-> ENGINE

    classDef truth fill:#4f46e5,stroke:#312e81,color:#fff
    class DEXIE truth
```

The shape worth noticing: **the UI never reads from the network.** It reads
IndexedDB through `useLiveQuery` and re-renders when that changes, whether the
change came from this device or arrived from another one. There is no loading
state for data, no refetch, no cache invalidation — because there is no second
copy of the truth to keep in step.

```
src/
├── app/          # shell, routing, theme
├── db/           # Dexie schema, the single write path, repositories
├── sync/         # HLC, merge, engine, transports
├── features/
│   ├── groups/   expenses/   settle/   receipts/   activity/   export/   auth/
├── lib/          # money, schemas, ids
└── components/ui # shadcn primitives
supabase/migrations/   # schema, RLS, the materialising trigger
```

## The sync engine

This is the part that was worth building. No ElectricSQL, no PowerSync — ten
modules and about 2,800 lines, a good share of that the commentary explaining
why. Every rule in it is there because of a specific way distributed state goes
wrong.

### Every write goes through one door

```ts
// db/write.ts — the row and its operation, in ONE Dexie transaction
await applyWrites(ctx, [rowWrite('expenses', id, groupId, { amount_paise })]);
```

The row update and the outbox entry are written in a single transaction. If
they could land separately, a crash in between would produce a change that
exists on this device and can never be pushed — silent, permanent data loss on
everyone else's phone. One transaction makes that unrepresentable.

### Hybrid Logical Clocks, not timestamps

Wall clocks are wrong. Phones drift, people change timezones, and a device
whose clock is five minutes fast would win every conflict for five minutes.

An HLC is `physical millis : counter : device id`, encoded at fixed width so
**lexicographic string order equals causal order**. The counter breaks ties
within a millisecond; the device id makes the order _total_, so every device
sorts two concurrent edits identically with no coordination.

When a device receives a remote timestamp it moves its own clock past it. A
device whose clock is behind would otherwise keep issuing timestamps that lose
every comparison, and its edits would be silently discarded as stale.

### Field-level merge — and why one version per row is not enough

Operations carry only the fields that changed, and **each field records the
HLC of the write that last set it**:

```ts
{ amount_paise: 250000, field_hlc: { amount_paise: "000000001765...:00001:a3f" } }
```

Asha edits an expense's amount, Ravi edits its description, both offline. Both
edits survive, because they touch different fields.

The subtler reason for per-field versions is that **one version per row is not
convergent**. With a single row version you cannot tell whether a field was
written by the operation that set that version or merely left untouched by it —
so a late-arriving older operation has no sound basis for deciding which fields
it may still fill in. Any heuristic there makes the result depend on arrival
order, which is exactly what sync must not do.

This was not theoretical. An earlier version of this merge kept one HLC per
row, and the convergence tests caught it: a create, an edit and a delete
replayed as `create→edit→delete` and `create→delete→edit` ended with
_different descriptions_, permanently. The fix was per-field versions; the
commit is [`5bc61bf`](../../commit/5bc61bf).

### Push, then pull

Push first, so a device reads a stream its own changes are already in — it sees
the merged result rather than a view that briefly omits its own work and then
jumps. It also means a change is durable on the server before anything can
overwrite it locally.

Pushes are keyed by a client-generated `op_id`, so re-pushing after a lost
response is a no-op rather than a duplicate. Entries leave the outbox **only
after the server confirms them**: losing a response costs one redundant
request, never a change.

The outbox drains in **strict order** and stops at the first failure. The
server materialises rows as well as logging operations, and those rows have
foreign keys — a membership that overtook the creation of its own group would be
rejected.

### Pulled changes never re-enter the write path

The pull path writes rows and queues **nothing**. If it went through
`applyWrites`, every change received would be pushed straight back, and two
devices would volley the same edit between them forever. There is a test for
exactly this.

Rows, clock and cursor advance in one transaction. Failing with the cursor
behind re-applies operations — harmless, because the merge is idempotent, which
is precisely why that is the safe direction to fail in. Failing with it ahead
would skip them forever.

### It polls as well as subscribing

Realtime is a doorbell, not a guarantee. Websockets drop and phones sleep, and
the failure mode of trusting one is a device that _looks_ connected and
silently stops receiving. A 30-second poll bounds how long that can last. The
cursor walk is the source of truth; Realtime only decides when it runs.

### Merging on the server too

A Postgres trigger materialises each operation into its row, running the same
field-level merge. The obvious alternative — the client upserting the merged
row alongside the operation — is a race: two clients each write the row as
_they_ see it, so the log ends up right and the row ends up wrong. A new device
then loads the wrong state and stays wrong.

Those rows are load-bearing, not a convenience: Row Level Security is keyed on
`group_members`, so an empty table would lock the app out of its own data.

### Tested against the ways it actually breaks

The sync tests run **two real engines over two real databases on one shared
log** — the only arrangement that catches an echo loop, a change stuck in the
outbox, or two phones that quietly disagree.

|                                   |                                                                                                                   |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Concurrent edits from two devices | both survive when fields differ; one wins identically on both when they clash                                     |
| Delete versus edit                | converges in all six orderings                                                                                    |
| Duplicate delivery                | the same operation ten times changes nothing                                                                      |
| Out-of-order delivery             | **all 24 permutations** of a four-operation history converge                                                      |
| Replay                            | a local write's own operations, replayed into an empty store, reproduce the row byte-for-byte — versions included |

## Tech decisions and their tradeoffs

**Money is integer paise, with a branded type.**

```ts
type Paise = number & { readonly [PAISE_BRAND]: 'paise' };
```

Floats cannot represent ₹0.10, and an expense splitter that loses a paisa per
split loses trust. The brand means a bare `number` will not type-check as
money, so the compiler enforces it rather than a convention. _Tradeoff:_ every
arithmetic operation goes through one module. That friction is the point — it
is what makes "where did this amount come from" answerable.

**Splits always sum to the expense, exactly.**
Remainders go to the earliest members by a deterministic rule, so two offline
devices computing the same split produce byte-identical results. _Tradeoff:_
someone is systematically a paisa worse off. The alternative is a group whose
balances never settle.

**Members reference `group_members.id`, never `users.id`.**
Guests are first-class, and signing in _links_ an account to the existing local
row rather than replacing it — so nothing created offline is orphaned.
_Tradeoff:_ an extra indirection in every query.

**Balances are derived, never stored.**
A stored balance is a second source of truth that sync can make stale.
_Tradeoff:_ recomputed on every render; fine at the scale of a group, and it
would need revisiting at thousands of expenses.

**Deletes are tombstones.**
A hard delete cannot sync: a device that was offline would simply re-create the
row on its next push. _Tradeoff:_ the database only grows.

**RLS is the only authorization layer.**
The browser talks to Postgres directly with the anon key; there is no server to
put a check in. The policies use `SECURITY DEFINER` helpers — load-bearing,
because a `group_members` policy that queries `group_members` recurses
infinitely. _Tradeoff:_ all authorization lives in SQL migrations, which are
harder to test than application code.

**Settlements are user-asserted.**
UPI deep links are one-way: no callback, no webhook, no way to confirm a
payment. Rather than imply otherwise, the UI says so in as many words:

> SplitSync cannot check whether a payment went through — UPI gives apps no way
> to confirm it. Marking this as paid only records it here, for everyone in the
> group.

_Tradeoff:_ someone can mark a payment they did not make. Any other design
would be a lie about what the app knows.

**OCR output is a draft, never an answer.**
The parser is biased toward under-detection: an ambiguous line is dropped
rather than guessed at, because a missed item costs a correction and an invented
one costs a wrong bill. _Tradeoff:_ more manual entry, on purpose.

**Offline is not an error.**
In an app built to split a bill in a basement, a red warning every time the
connection drops would be calling the design a fault. Offline reads as a calm
state; alarm is reserved for a queue that has stopped making progress — the one
case where a user's changes really are at risk.

## What I would do next

- **Attachment sync.** Receipt images are local-only; syncing them needs
  Supabase Storage and a deduplication strategy.
- **Compact the operation log.** It grows forever. Snapshot-and-truncate per
  group, once every device has passed a cursor.
- **Per-field attribution in the UI.** The data supports "Ravi changed the
  amount"; the activity feed only says "Ravi edited Dinner".
- **Multi-currency.** The schema has a `currency` column and the money module
  has one currency. Honest scoping, not an oversight.
- **A real merge-conflict notice.** Last-writer-wins is right for amounts and
  wrong for a description two people rewrote; the losing value is in the log and
  could be offered back.
- **Property-based tests for the merge.** The 24-permutation test is
  exhaustive for four operations; `fast-check` would go further.

## Testing

480 unit tests and 3 end-to-end specs.

```bash
npm run verify     # everything CI runs
npm run test:e2e   # Playwright, against a production build
```

The weight is deliberately where the risk is: money arithmetic, the splitters,
debt simplification, the HLC, and the merge. The browser tests cover only what
a browser can uniquely show — that the parts are wired together, and that data
survives a reload with the network off.

## Licence

MIT.
