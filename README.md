# SplitSync

Offline-first expense splitting for India. Split group spends, settle up over
UPI, and keep working with no internet — the local IndexedDB store is the source
of truth, and the network is only ever a background sync.

> **Status: Phases 1–3 complete.** Groups, expenses, balances and UPI
> settle-up all work with no connection, and every write is queued for the
> Phase 5 sync engine. See [Roadmap](#roadmap). The full README (architecture diagram, sync-engine
> write-up, screenshots) lands in Phase 9.

## Stack

| Concern    | Choice                                                 |
| ---------- | ------------------------------------------------------ |
| UI         | React 18, Vite 8, TypeScript 6 (strict), Tailwind v4   |
| Components | shadcn/ui (new-york), lucide-react                     |
| Local data | Dexie.js (IndexedDB) + `useLiveQuery` — _Phase 2_      |
| Sync       | Hand-rolled outbox + hybrid logical clock — _Phase 5_  |
| Backend    | Supabase (Postgres + Auth + Realtime), RLS — _Phase 4_ |
| Offline    | `vite-plugin-pwa` / Workbox, installable               |
| Tests      | Vitest + React Testing Library; Playwright — _Phase 8_ |

## Run locally

```bash
nvm use            # Node 22.14+
npm install
npm run dev        # http://localhost:5173
```

No `.env` is needed yet — nothing talks to the network until Phase 4. When it
does, copy `.env.example` to `.env`.

```bash
npm run verify     # format + lint + typecheck + test + build, as CI will
npm test           # unit tests
npm run build && npm run preview   # the only way to exercise the service worker
```

## Design decisions so far

**Money is integer paise, and the type system enforces it.** `0.1 + 0.2` is not
`0.3` in binary floating point, and in a splitter those lost fractions become a
group that can never settle to zero. `src/lib/money.ts` exports a _branded_
`Paise` type, so a bare `number` will not type-check as money — the only way in
is through a validating constructor. Arithmetic lives in that module too,
keeping every rounding decision in one audited file.

**Rounding is deterministic, not fair-ish.** Splitting ₹10.00 three ways leaves
one paisa over. It always goes to the earliest member in the caller's order.
Two devices splitting the same expense while offline must produce byte-identical
splits, or the sync engine would later see a conflict that is not real.

**Amounts are parsed, not `parseFloat`ed.** `parseAmountToPaise` reads the whole
and fractional parts as separate integers, so `"8.37"` is exactly `837`. It also
accepts `₹`, `Rs`, and Indian digit grouping, and returns a result object rather
than throwing — invalid form input is an expected state, not an exception.

**Every write goes through one function.** `applyWrites` updates the row and
appends its sync operation to the outbox _in a single Dexie transaction_. If
those could diverge, a crash between them would leave a change that exists
locally and can never be pushed — silent, permanent data loss on every other
device. Repositories express intent; that one function owns versioning,
diffing and queueing.

**Operations carry changed fields, not whole rows.** If Asha edits an expense's
amount offline while Ravi edits its description, the two operations touch
disjoint fields and both survive. Shipping whole rows would make one of them
lose their edit for no reason.

**Deletes are tombstones.** A device that was offline cannot learn about a row
that simply vanished — it would push it straight back on its next sync.

**Members are not users.** Expenses reference `group_members.id`, never
`users.id`, so a group can contain people who will never install the app. A
guest can later be claimed by a real account without rewriting a single
expense.

**The HLC separator is `:`, not `-`.** Device ids are UUIDs, which are full of
hyphens, and the node id is the last field of an encoded timestamp. Fixed-width
fields mean plain string ordering _is_ causal ordering, so the database can
sort on the raw column.

**Balances are derived, never stored.** A stored balance is a second source
of truth that must be kept in step with every expense edit and every operation
arriving from sync, and a stale balance is worse than a slow one. Groups are
small, so recomputing from the rows is instant.

**Debt simplification is the greedy heuristic, knowingly.** Repeatedly settle
the largest debtor against the largest creditor: at most `n-1` payments
instead of up to `n(n-1)/2`. Finding the true minimum is NP-hard, and greedy
is within one payment of optimal at the group sizes that exist in real life.
Ties break on member id so every device suggests an identical plan — otherwise
two phones would show different settlements for the same group and both would
look wrong.

**UPI payment and recording it are separate steps, because they are.** A
`upi://pay` link is one-way: no callback, no webhook, no status to read. The
app hands off to the user's UPI app and never hears back, so a settlement is
recorded only when the user says they paid — and the dialog says exactly that
rather than implying a check it cannot perform.

**TypeScript 6, not 7.** TypeScript 7 is current, but `typescript-eslint` still
pins `typescript <6.1.0`, so type-aware linting would break. Pinned to `6.0.3`
until that lands.

## Roadmap

- [x] **Phase 1** — Setup, tooling, PWA shell, money utilities
- [~] **Phase 2** — Domain core done (HLC, ids, schemas, split engine); Dexie
  schema, repositories and UI pending
- [x] **Phase 3** — Balances, debt simplification, UPI settle-up + QR
- [ ] **Phase 4** — Supabase schema, RLS policies, auth
- [ ] **Phase 5** — Sync engine: HLC, outbox, push/pull, conflict resolution
- [ ] **Phase 6** — Receipt OCR with per-item assignment
- [ ] **Phase 7** — Activity feed, CSV export, dark mode, PWA polish
- [ ] **Phase 8** — Playwright e2e, GitHub Actions CI, deployment guide
- [ ] **Phase 9** — Full README and architecture write-up

## Licence

MIT
