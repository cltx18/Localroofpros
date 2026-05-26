# Local Roof Pros

Round-robin roofing lead platform for the Denver Metro. Same architecture as `restoroute`: Node + Express + better-sqlite3 + Twilio, deployed on Railway.

## What it does

1. Homeowner submits the lead form on `/`
2. Server saves the lead, picks the next vendor in the queue (oldest `last_called_at` first)
3. Twilio dials that vendor from the LocalRoofPros 888 number
4. Vendor answers → TwiML connects them to the homeowner, records the call
5. If vendor doesn't answer in 25s (or hits voicemail) → next vendor in queue, up to 4 attempts
6. Inbound calls to the 888 number are also round-robined to the next vendor

## Stack

- **Backend**: Node 20+, Express, better-sqlite3
- **Telephony**: Twilio (voice + recording)
- **Frontend**: Vanilla HTML (`public/`)
- **Host**: Railway (or any Node host with persistent disk for SQLite)

## Deploy from iPhone — 5 minutes

### 1. Get the code onto GitHub

- Open **Working Copy** → "+" → "Clone repository" or "Create new"
- Or use the **GitHub** app → "+" → New repo → name `localroofpros`
- Add these files. Either drop the zip in via Files app + Working Copy, or paste each file via GitHub's web editor on Safari (works fine on iPhone)

### 2. Buy the Twilio number

- Open **Twilio Console** in Safari (sign in)
- Phone Numbers → Buy a Number → toggle **Toll Free** → pick an 888
- Voice & Fax → "A call comes in" → Webhook → `https://YOUR-RAILWAY-URL/twilio/voice` (POST)

### 3. Deploy to Railway

- **railway.app** in Safari (or Railway iOS browser)
- New Project → "Deploy from GitHub" → pick `localroofpros`
- Add a Volume mounted at `/app` (for the SQLite file to persist across deploys)
- Variables tab → paste from `.env.example`:
  ```
  TWILIO_ACCOUNT_SID
  TWILIO_AUTH_TOKEN
  TWILIO_NUMBER       (the new 888 you just bought)
  PUBLIC_URL          (your Railway URL — set after first deploy)
  ADMIN_PASSWORD
  NODE_ENV=production
  ```
- Deploy. Once it's live, copy the Railway URL and update `PUBLIC_URL` + the Twilio webhook to point at it.

### 4. Add your first vendors

- Visit `https://YOUR-URL/admin` (basic auth: user `admin`, password from env)
- Add a vendor with their cell # → submit the lead form on `/` to test

### 5. Domain

- Namecheap mobile → buy `localroofpros.com` (or similar)
- Railway → Settings → Custom Domain → point CNAME

## Local dev

```bash
npm install
cp .env.example .env  # fill in
npm run dev
```

## Files

- `server.js` — all routes, round-robin, Twilio webhooks, admin API
- `public/index.html` — landing page (hooked up to `/api/lead`)
- `public/admin.html` — vendor/lead/call dashboard
- `package.json` — deps
- `.env.example` — config template

## Notes

- **Voicemail detection** is on (`machineDetection: 'Enable'`). If the call goes to voicemail, the bridge hangs up so the lead falls through to the next vendor.
- **Recording** is on for every call. Recording URLs land in the admin panel.
- **Twilio signature validation** is enforced when `NODE_ENV=production` — webhook URLs must match `PUBLIC_URL` exactly.
- **Fallback chain**: 4 attempts max. Edit `MAX_ATTEMPTS` and `RING_TIMEOUT` env vars to tune.

## Next steps

- Add 16 city landing pages for SEO (Denver, Aurora, Lakewood, ...)
- Vendor self-serve portal (opt in/out, see leads)
- SMS notifications to vendors via Twilio in addition to the call
- GHL webhook to push leads into a CRM pipeline
