# Deploying SplitSync

Vercel's free Hobby tier is enough: the app is static files plus a service
worker, and all the state lives in the browser and in Supabase.

## 1. Push to GitHub

```bash
git remote add origin git@github.com:<you>/splitsync.git
git push -u origin main
```

## 2. Import the project

1. [vercel.com/new](https://vercel.com/new) → **Import** the repository.
2. Vercel detects Vite. The defaults are already right:
   - Framework preset: **Vite**
   - Build command: `npm run build`
   - Output directory: `dist`
   - Install command: `npm install`

Leave them alone. `npm run build` runs `prebuild`, which copies the Tesseract
WebAssembly files out of `node_modules` — so a deployment that overrides the
build command loses receipt scanning.

## 3. Environment variables

**Settings → Environment Variables**, for Production _and_ Preview:

| Name                     | Value             |
| ------------------------ | ----------------- |
| `VITE_SUPABASE_URL`      | your project URL  |
| `VITE_SUPABASE_ANON_KEY` | your **anon** key |

Both are safe in a browser bundle — the anon key only grants what Row Level
Security allows. Never add the `service_role` key: it bypasses RLS entirely,
and anything in a `VITE_`-prefixed variable is compiled into JavaScript that
every visitor downloads.

Deploy with neither set and the app still works, local-only, with the badge
reading "On this device". That is a legitimate way to demo it.

## 4. Point Supabase back at the deployment

In Supabase, **Authentication → URL Configuration**:

- **Site URL**: `https://splitsync-tau.vercel.app`
- **Redirect URLs**: add both
  - `https://splitsync-tau.vercel.app/**`
  - `http://localhost:5173/**`

The app passes `window.location.origin` as its redirect, so whichever origin
you open it on must be on that list. Google Cloud needs no change: with
Supabase-managed OAuth, Google only ever redirects to Supabase's own
`/auth/v1/callback`, and Supabase does the hop back to the app.

Without this the magic link lands on an "invalid redirect" error. The wildcard
matters for preview deployments; add `https://*-your-team.vercel.app/**` too if
you want sign-in to work on preview branches.

## 5. What `vercel.json` is for

It is checked in, so none of this needs doing by hand. Three things in it are
not defaults and matter:

- **The SPA rewrite.** `/groups/<id>` is a client-side route; without the
  catch-all to `index.html` a hard refresh on one is a 404. Vercel applies
  rewrites only after looking for a real file, so this cannot shadow an asset.
- **`Cache-Control: max-age=0, must-revalidate` on `sw.js`.** Everything else
  in `dist` has a content hash in its name and is immutable for a year. The
  service worker does not, so if it were cached the same way, a browser could
  keep serving last month's app forever — and a PWA that cannot be updated is
  worse than no PWA.
- **`X-Frame-Options: DENY` and friends.** Cheap, and the app has no reason to
  be framed by anyone.

There is deliberately no Content-Security-Policy. Getting one right here means
allowing `wasm-unsafe-eval` and `blob:` workers for Tesseract, and a CSP that
is wrong in a way nobody notices until OCR breaks offline is worse than an
honest absence. It is in [what I would do next](../README.md#what-i-would-do-next).

## Checking the deployment

The things worth actually verifying, because they are the things that break:

1. **It loads.** Open the URL.
2. **It installs.** On Android Chrome an install prompt should appear; on iOS
   Safari, _Share → Add to Home Screen_.
3. **It works offline.** Open DevTools → Network → **Offline**, then reload.
   The app should still open and your groups should still be there. This is the
   single most important check — if it fails, the service worker did not
   register, and the app is an ordinary website.
4. **Sync works.** Sign in on two browsers, add an expense in one, and watch it
   arrive in the other. The badge should read "Synced".
5. **Scanning works.** Scan a receipt once with a connection, then go offline
   and scan another. The second should work, because the language model is
   cached after the first.

## A note on cost

Everything here is free, and stays free at any plausible scale for this app:

- **Vercel Hobby** — 100 GB bandwidth a month. The app is ~192 kB gzipped on
  first load (182 kB of JavaScript, 10 kB of CSS) and served from cache
  afterwards.
- **Supabase Free** — 500 MB of Postgres and 5 GB of egress. The operation log
  is the only table that grows without bound; at a few hundred bytes per
  change, a very active group writes a few megabytes a year.

The one thing to watch: Supabase pauses a free project after a week with no
requests. The app keeps working — the local database is the source of truth —
and sync resumes when the project wakes up.

## If sync stops working

In order of likelihood:

1. **Badge says "On this device"** — the environment variables are missing from
   the deployment, or you set them and did not redeploy.
2. **Badge says "Retrying"** — check the browser console. A `42501` error is Row
   Level Security refusing the write, which usually means the third migration
   has not been run.
3. **Badge says "Synced" but nothing arrives** — Realtime is not enabled on the
   `operations` table. The app still syncs on its 30-second poll, so this looks
   like slowness rather than failure. See `docs/supabase-setup.md`.
