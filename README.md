# Canvass tracker

A phone-first web app for tenant organizing. Canvassers search a unit, see what's known about it, and log the conversation in under a minute. Everything lives in a Google Sheet that your organizers already know how to use; the app reads and writes it directly, so there's no vendor holding your tenants' data and nothing to export.

Built for the Woodland Manor campaign of the Oklahoma Tenants Union. Made to be forked: point it at your own sheet, or let it build one.

## What canvassers get

- **Search** by unit, building, or name. A "Needs a knock" filter shows units never contacted or overdue (past the stale window, 30 days by default; it says "Overdue", not how long; clear the number on the Dashboard to turn Overdue off).
- **A tenant screen**: status, phone (tap to call), a "before you knock" note, grievance tags, the last conversation, and any follow-up due with a "Mark done" button.
- **A log form** with big tappable buttons for how and what happened, free text for the rest. Saving writes the conversation to the sheet and creates the tenant's row if the unit is new.
- **Other people in the unit**: a button on the form (closed by default) opens name, phone, email and consent boxes for a roommate or family member. They're kept on an optional `Household members` tab, one row per person, and listed on the tenant screen. A switch on each person makes them the unit's main contact, trading places with the current one.
- **Spotting leaders**: the door form asks "Who do neighbors go to when something goes wrong?" (names counted per tenant in *Times named by neighbors*, with a Dashboard list of the most named) and offers *Leadership signals* tags grouped into Following, Initiative and Context.
- **Edit details** from the phone: status, tags, contact info, notes.
- **Someone new lives here**: when a tenant moves out, one action copies the old tenant's whole row, and their household members, to a `Former tenants` tab (created when first needed, with the date and who replaced them), then clears the person-level fields on the unit (listed in `personFields`) for the new tenant. The unit's grievances and conversation history stay.

No Google sign-in and no passwords. The canvasser list in the sheet is the gate: a canvasser enters their email, and a one-time sign-in link is sent only if that email is on the list. The phone stays signed in for a few days, then they sign in again. Removing a name from the sheet signs that person out everywhere.

## What organizers get

- The sheet, exactly as before. The app adds rows and edits cells; formulas, filters and the Dashboard keep working.
- `/admin`: a setup wizard, a door-form builder (questions, order, wording, kinds, validation), a printable QR code for the sign-in page, a personal link per canvasser, and an overview of which fields are in use.
- Settings stored in a hidden tab inside the sheet, so they move with the data if the sheet changes hands.

## Set it up

You need: a Google account, a place to run a small Node app (Railway, Render, Fly, a Docker host, or any computer), and 15 minutes.

### 1. Service account (the app's own Google identity)

1. Go to https://console.cloud.google.com and create a project (any name).
2. APIs & Services > Library > enable **Google Sheets API**.
3. IAM & Admin > Service Accounts > Create. Name it `canvass-app`. No roles needed.
4. Open it > Keys > Add key > JSON. A file downloads. It's a password: keep it private, never commit it.
5. Copy the service account's email (ends in `iam.gserviceaccount.com`).

### 2. The sheet

Either:

- **Existing sheet**: open it, Share, add the service account email as **Editor**.
- **New sheet**: create a blank Google Sheet, name it, Share it with the service account email as **Editor**. The wizard builds the rest.

Copy the sheet's ID from its URL: the long string between `/d/` and `/edit`.

### 3. Deploy

**Railway**: New project > Deploy from GitHub repo > pick your fork. Railway detects Node. Under Variables add the four below, then Settings > Networking > Generate domain.

**Anywhere else**: `docker build -t canvass .` and run it with the same variables, or `npm ci && npm start` on any machine with Node 18+.

Variables:

| Name | What |
|---|---|
| `SHEET_ID` | from the sheet URL |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | the whole JSON key file as one value (base64 also accepted) |
| `APP_SECRET` | a long random string (`openssl rand -hex 32`). Personal links derive from it; changing it invalidates them |
| `ADMIN_KEY` | another long random string; unlocks `/admin` |

Optional: `BASE_URL` (public address, for links behind a proxy), `APP_NAME`, `TZ`, `PORT`.

Open `https://your-domain/healthz`. `{"ok":true,"configured":false}` means it's running and waiting for setup.

### 4. Run setup

Open `https://your-domain/admin?key=YOUR_ADMIN_KEY`.

- **Use my existing sheet**: the wizard reads every tab and header, guesses which tab holds tenants, which holds conversations, and which holds dropdown lists, and guesses each column. Correct anything it got wrong and save. Required columns are: unit, name and status for tenants; date, unit, canvasser, how and what happened for conversations; canvasser names, how, what happened and statuses on a lists tab. Everything else is optional and simply doesn't appear if it's missing.
- **Build a new tracker**: name the campaign, say whether units sit inside numbered buildings, tick the fields you want, edit the dropdown choices, list your canvassers. It creates `Tenants`, `Interactions`, `Lists` and `Dashboard` tabs with headers, dropdowns, checkboxes, and the formulas that link conversations to tenants (last contact, last response, contact status).

**The door form.** After setup, **Door form** in `/admin` lists every question canvassers answer. For each: the column it writes (a conversation column, or a tenant column that is pre-filled from the tenant's row and saved back), its kind (short or long text, phone, email, date, number, checkbox, pick one as buttons or a dropdown, pick many as chips), label, hint and placeholder, whether it's required, a pattern the answer must match with the message to show when it doesn't, whether the answer stays filled for the next conversation, and layout (a section heading, side-by-side rows, a checkbox tucked under the field above it, chips grouped by theme). Any column on either tab can become a question. The server checks every answer against the same rules, so the sheet only ever receives what the form allows. Phone numbers and emails are checked as the canvasser leaves the box (`lib/contact.js`, shared by phone and server): US numbers are stored as `(405) 555-0100`, international ones as `+` and digits, a likely typo in an email domain gets a one-tap fix, and a bad entry blocks the save with a message under the field.

If the sheet already matches the default layout (the Woodland Manor one, headers in `config/default.json`), the app configures itself on first start and the wizard is only needed to change things.

### 5. Canvassers and signing in

The **Canvassers** step in `/admin` is the list of who may sign in: names, and the email each person will sign in with (stored on the lists tab; emails go in a "Canvasser email" column if the sheet has one). Removing a name signs that person out on every phone.

**Email sign-in** (needs the SMTP variables below). The sign-in page asks for an email. If it's on the list, the app emails a link that works once, within 15 minutes; tapping it signs that phone in for 3 days (`sessionDays` in the settings, up to 30), after which they sign in again. An email that isn't on the list gets the same "check your email" screen and nothing is sent, so the page can't be used to find out who's on the list. **Sign-in** in `/admin` shows a QR code for that page that never changes: print it, project it, post it in the group chat.

**Personal links**, for anyone without an email or without SMTP set up: **Sign-in** lists a link per canvasser that signs them straight in. One *Send link* button per person: with SMTP set and an email on file, the app emails it to that one person (it becomes *Resend link* afterwards); otherwise it opens the phone's share sheet with the message written. These links don't expire; removing the name revokes them. Changing `APP_SECRET` signs everyone out and invalidates every link.

| Name | What |
|---|---|
| `SMTP_HOST` | e.g. `smtp.gmail.com` |
| `SMTP_PORT` | `465` (default) or `587` |
| `SMTP_USER` | the sending address, e.g. your organization's Gmail |
| `SMTP_PASS` | its password. For Gmail, an **app password** (Google Account > Security > 2-Step Verification > App passwords), not the account password |
| `MAIL_FROM` | optional display form, e.g. `Riverside Tenants <riverside@gmail.com>` |

For local development, `MAIL_LOG=1` prints emails to the console instead of sending them.

## How the sheet is used

| Tab | The app... |
|---|---|
| Tenants | reads every row with a unit; writes a new row when a new unit is logged; edits the fields listed in `editableFields` |
| Interactions | writes one row per saved conversation, after the last row that has a date |
| Lists | reads dropdown choices, canvasser names and emails; writes personal links if a links column exists |
| Household members (optional) | one row per extra person in a unit: building, unit, name, phone, email, consent boxes, notes, added. Matched by unit and name; the form adds or updates. Without this tab the "other people" button doesn't appear |
| Formula columns | never written. The app writes `null` for those cells, which the Sheets API treats as "leave alone" |

Columns are found by header text, never by position, so you can reorder or insert columns freely. The "last filled row" is found from the unit / date column, because checkbox columns put a value on every row down to 1000 and would otherwise fool an append.

The key that links a conversation to a tenant is `building-unit` (`8659-4`) or just the unit when there's no building column. On a built sheet it's a formula column; on a mapped sheet the app computes it if the sheet doesn't.

## Configuration reference

`config/default.json` is the starting point for both wizards and the fallback when a sheet has no saved settings. The saved settings live in the hidden `Canvass config` tab (cell A2, JSON). Keys:

- `appName`, `timeZone`
- `tabs`: names of the tenants / interactions / lists / dashboard tabs
- `columns.<tab>`: `{ field: "Header text" }`. Remove a field to tell the app the sheet doesn't have it.
- `checkboxFields`, `formulaFields`: which fields are checkboxes (read/written as TRUE/FALSE) and which are formulas (never written)
- `editableFields`: tenant fields organizers may change from the phone
- `personFields`: tenant fields that belong to the person rather than the unit; "Someone new lives here" clears them
- `form.fields`: the door form, one entry per question, in order. Each has `id` (a column key from `columns`, with `target: "tenant"` for a tenant-row column, or `h:Header text` for any other column), `kind` (`text`, `textarea`, `tel`, `email`, `date`, `number`, `checkbox`, `choice`, `select`, `tags`), `label`, `hint`, `placeholder`, `required`, `pattern` + `patternHint`, `sticky` (keep the answer for the next conversation), `list` or `options` for choices, `grouped` (chips by `tagGroups`), `onlyOn` (a tenant checkbox the form can set but never clear), and layout: `section` / `sectionHint`, `row` (questions sharing a row name sit side by side), `under` (inside the previous question's box). The **Door form** page in `/admin` edits all of this; older configs with `formFields` / `extraFields` are read as before.
- `tagGroups`: `[{ "label": "Inside the unit", "tags": [...] }]`, how pick-many chips are grouped; tags not in any group appear under "Other"
- `sessionDays`: how long a sign-in lasts before the canvasser signs in again (default 3, up to 30)
- `newUnitStatus`: status given to a tenant row created from a conversation, by response
- `contactStatus`: stale window, dead-end statuses, and label text used by the built formula
- `tagGroups`: `[{ "label": "Inside the unit", "tags": [...] }]`, how grievance tags are grouped on the phone; tags not in any group appear under "Other"
- `defaultLists`: dropdown choices the build wizard starts from

To change settings for a sheet that's already configured, re-run the mapping wizard; it starts from the saved settings.

## Development

```
npm install
npm run dev          # mock sheet with invented sample data; admin key and secret are "dev"; emails print to the console
npm run dev:blank    # mock blank sheet, to try the build wizard
npm test             # tracker, schema, wizard logic, auth
```

Local URLs: `http://localhost:3000/admin?key=dev`. The sign-in QR and personal links are under Sign-in.

Code map: `server.js` (routes), `lib/schema.js` (headers to columns), `lib/tracker.js` (read/write logic), `lib/setup.js` (inspect, guess, build, saved settings), `lib/admin.js` (organizer pages), `lib/auth.js` (links and cookies), `public/` (the canvasser UI, one file of plain JS).

## Privacy notes

- Every page and API call that shows tenant data requires a valid sign-in. When a sign-in ends, an open app wipes the screen and goes to the sign-in page (on a timer, on waking the phone, or when the server refuses a request), and tenant data is sent with `Cache-Control: no-store` so the Back button can't bring it back.
- Tenant data stays in your Google Sheet and in the browser of a signed-in canvasser. The app server holds it in memory for 15 seconds at a time (a read cache) and logs nothing about tenants.
- Sign-in links and cookies are signed bearer tokens; nothing is stored server-side. A personal link signs in as that person until their name is removed, so don't post those publicly (the sign-in QR is meant to be shared: it only ever emails addresses already on the list). Changing `APP_SECRET` signs everyone out.
- The service account key gives full edit access to any sheet shared with it. Keep it in the host's secret store only.
- This repo's sample data is invented. Keep it that way in your fork: never commit a real sheet export.

## Moving hosts or accounts

Nothing about the data moves. Deploy the same repo elsewhere with the same four variables (same `APP_SECRET` keeps existing links valid), generate a domain, and either set `BASE_URL` or hand out fresh links. The service account, the sheet share, and the settings in the sheet are unchanged.

## License

CC0. Take it, change it, organize.
