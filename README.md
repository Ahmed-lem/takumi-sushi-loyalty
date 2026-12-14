# Takumi Sushi: digital loyalty card

The loyalty rule is simple: 5 visits = 6 free sushi plates. Customers get a personal card in their phone's browser, with no app to download. They can add it to the Home Screen, or to Apple Wallet or Google Wallet once you've set those up. Staff scan the card at the till. You manage everything from the admin dashboard.

The app runs on **Vercel** for hosting and the server functions, and **Supabase** for the Postgres database.

| Page | Who uses it |
|---|---|
| `/` | Customers sign up here. |
| `/c/<personal-key>` | The customer's own card, with a live QR code, stamps, inbox, offers and profile. |
| `/staff` | The till. Staff scan with the camera (or a photo), add stamps and redeem rewards. |
| `/admin` | The dashboard: KPIs, customers, campaigns, automations A–G, rules, staff, logs and CSV exports. |
| `/setup` | First-run checklist. It generates your secret keys and creates the database. |

---

## Deploy in about 15 minutes

**You need:** a free [Supabase](https://supabase.com) account, a free [Vercel](https://vercel.com) account and a free [GitHub](https://github.com) account.

1. **Put the code on GitHub.** Create a new private repository, then upload the contents of this folder. Don't upload `node_modules` or `.env`.
2. **Create the database.** In Supabase, click **New project** and choose a region close to the restaurant. Then go to **Connect → Transaction pooler** and copy the URI. It looks like `postgresql://postgres.xxxx:[YOUR-PASSWORD]@aws-0-eu-west-3.pooler.supabase.com:6543/postgres`. Replace `[YOUR-PASSWORD]` with your database password.
3. **Import into Vercel.** Click **Add New → Project** and pick the repository. Leave **Framework preset: Other**. Under **Environment Variables**, add `DATABASE_URL` with the URI from step 2. Then click **Deploy**.
4. **Open `https://<your-app>.vercel.app/setup`.** The page generates the missing secret keys for you:
   - `SESSION_SECRET`, `QR_SECRET`, `CRON_SECRET`
   - `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`

   Copy them, paste them into **Vercel → Settings → Environment Variables** (you can paste the whole block at once), then go to **Deployments → ⋯ → Redeploy**.
5. **Go back to `/setup`.** Enter your `CRON_SECRET` as the setup code, plus your name, email and password, then click **Set up the database**. This creates the tables and your owner account. You can also add 60 sample customers to explore, and remove them later from Admin → Customers.
6. **Optional: set `APP_URL`** to your final address, for example `https://card.takumisushi.fr`. This is needed for the Wallet passes and for the links in emails and SMS. Then redeploy.

That's it. Open `/admin` and sign in. Add your team under **Staff**, put the `/staff` page on the till tablet, and print a QR code that points customers to `/`.

> **Custom domain:** in Vercel go to **Settings → Domains**. Then set `APP_URL` to that domain and redeploy.

### Daily automations

`vercel.json` runs `/api/cron/daily` every day at 09:00 UTC. Vercel signs the request with `CRON_SECRET`. The daily job handles:
- the inactivity message (D)
- reward reminders (F)
- weekly personalised offers (G)
- reward expiry
- scheduled campaigns

On the free Vercel plan, cron jobs run at most once a day. Scheduled campaigns are also sent whenever someone opens the admin. You can also run the job any time from **Admin → Automations → Run daily job now**.

---

## Adding the card on a phone

- **iPhone:** open the personal link in **Safari** → Share → **Add to Home Screen**. If the link was opened inside Instagram, Gmail or WhatsApp, choose "Open in Safari" first. The card page explains this to customers.
- **Android:** the card shows an **Add card to Home Screen** button. You can also use Chrome's menu → *Install app*.
- **Push alerts:** the customer taps **Turn on** on their card. On iPhone this works only from the Home Screen icon (iOS 16.4 or later), because that's an Apple rule. Adding a Wallet pass does *not* turn on push alerts.
- **Apple Wallet / Google Wallet buttons:** these appear automatically once you set the credentials below.

## Optional services

| Feature | Environment variables | Where to get them |
|---|---|---|
| Email | `RESEND_API_KEY`, `EMAIL_FROM` (e.g. `Takumi Sushi <hello@takumisushi.fr>`) | [resend.com](https://resend.com). Verify your domain first. |
| SMS | `TWILIO_SID`, `TWILIO_TOKEN`, `TWILIO_FROM` | [twilio.com](https://twilio.com). Then tick **SMS channel switched on** in Admin → Rules & settings. |
| Apple Wallet | `APPLE_PASS_TYPE_ID`, `APPLE_TEAM_ID`, `APPLE_WWDR_CERT`, `APPLE_SIGNER_CERT`, `APPLE_SIGNER_KEY`, optional `APPLE_SIGNER_KEY_PASSPHRASE` | See below. Needs an Apple Developer account (99 USD a year). |
| Google Wallet | `GOOGLE_ISSUER_ID`, `GOOGLE_SERVICE_ACCOUNT` | See below. Free. |

You can paste certificates and keys either as PEM text or as base64 of the PEM file (`base64 -i file.pem`).

### Apple Wallet

1. Go to [developer.apple.com](https://developer.apple.com/account/resources/identifiers/list/passTypeId) → Identifiers → **+** → **Pass Type IDs**, and create `pass.fr.takumisushi.loyalty` (use your own domain). That value is `APPLE_PASS_TYPE_ID`. Your Team ID, shown at the top right, is `APPLE_TEAM_ID`.
2. Create a **Pass Type ID certificate** for that ID: upload a CSR made in Keychain Access, then download the `.cer` file.
3. Convert the certificate into the files the app needs:
   ```
   openssl x509 -inform der -in pass.cer -out signer.pem                     # APPLE_SIGNER_CERT
   # export the private key from Keychain as key.p12, then:
   openssl pkcs12 -in key.p12 -nocerts -out signer.key -nodes -legacy        # APPLE_SIGNER_KEY
   curl -O https://www.apple.com/certificateauthority/AppleWWDRCAG4.cer
   openssl x509 -inform der -in AppleWWDRCAG4.cer -out wwdr.pem              # APPLE_WWDR_CERT
   ```
4. Set the variables and `APP_URL`, then redeploy.

Once that's done, the pass updates itself on the customer's phone after every stamp. The app implements Apple's PassKit web service at `/api/passkit`, and the same certificate is used for the update pushes.

### Google Wallet

1. In the [Google Pay & Wallet Console](https://pay.google.com/business/console), open **Google Wallet API** and copy your **Issuer ID** (`GOOGLE_ISSUER_ID`).
2. In Google Cloud, enable the **Google Wallet API** and create a **service account**. Create a JSON key for it, then paste the whole JSON (or its base64) into `GOOGLE_SERVICE_ACCOUNT`.
3. Back in the Wallet console, go to **Users** and add the service account email as a developer.
4. Redeploy. The loyalty class `<issuer>.takumi_sushi_loyalty` is created automatically the first time someone clicks **Add to Google Wallet**. While Google reviews your account, only test users can save passes; request publishing access in the console.

---

## Security and anti-fraud

- **Customers can't add their own stamps.** Opening or refreshing a card only reads data. Stamps are written by a database function that runs only for a signed-in staff member, after a fresh scan and with a receipt number.
- **The QR code changes every 30 seconds.** It is signed with HMAC and accepted for about 90 seconds, so screenshots stop working. Wallet passes use a separate signed code, and the till shows that the scan came from Wallet.
- **Each scan is limited.** A scan opens a 5-minute session for one staff member and allows one stamp.
- **Each receipt counts once.** A unique database index enforces this, even with simultaneous requests (this is tested).
- **Stamps follow your rules.** You set the minimum spend, the cooldown between visits, the daily limit, the dine-in-only option and the redemption days.
- **The audit trail can't be edited.** Every transaction stores a timestamp, the staff member and the source. Rejected attempts are logged as well, and the table is append-only.
- **Roles are checked on every request.** Staff can stamp. Managers can also do manual lookups, open the admin and send campaigns. Admins can also change rules, automations and the team. Logins lock for 15 minutes after 5 wrong passwords.
- **Consent is recorded.** Each consent and withdrawal is stored with its source. Offers go only to customers who opted in, with a frequency cap. Customers can delete their card, which erases their personal data.
- **Supabase's public keys can't read anything.** Every table has row-level security with no policies; only the app's server connects.

## Running it on your computer (optional)

```
npm install
cp .env.example .env        # fill DATABASE_URL, ADMIN_EMAIL, ADMIN_PASSWORD
node scripts/setup.js --secrets >> .env
npm run setup:demo          # tables + owner account + sample data
npm run dev                 # http://localhost:3000
TEST_DATABASE_URL=postgres://…/scratch_db npm test     # 22 end-to-end tests (wipes that database!)
```

## Project layout

```
api/router.js        the only serverless function; every /api/* route
lib/                 core (db, http, security), auth, token (QR), loyalty, notify, automations, admin, wallet
db/schema.sql        tables, stamp/redeem transaction functions, append-only trigger, segments view, defaults
public/              customer card, staff till, admin, setup page, service worker, icons
wallet-model/        Apple Wallet pass images
scripts/             setup, demo data, local dev server
tests/api.test.js    end-to-end tests (real Postgres, mock push/email/SMS, signed pass checks)
```
