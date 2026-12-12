# Talanta Sports City

## Requirements and local development

Requires Node.js 22.13 or newer. The site uses the Node.js built-in HTTP
server and SQLite; no frontend framework or database service is required.

Set `ADMIN_PASSWORD` in your private shell environment or hosting secret
manager before the first start. It must be at least 12 characters. You can
also set `ADMIN_USERNAME`; it defaults to `admin`. The first administrator is
created from these values when the database has no admin accounts. Passwords
are stored as salted scrypt hashes. Do not put credentials in this file, source
control, or public frontend files.

```powershell
npm start
```

Open `http://localhost:3000`. To change the port, set `PORT` in the environment.
Run the integration tests with:

```powershell
npm test
```

If an admin password is forgotten after an account exists, changing `.env`
alone does not update the stored password. Set `ADMIN_USERNAME` to the account
to reset and `ADMIN_PASSWORD` to the new password in your ignored `.env` file,
then run this command from the project directory:

```powershell
node --env-file-if-exists=.env server.js --reset-admin-password
```

The command updates the password hash and revokes that account's sessions
without deleting bookings or other database data. If `ADMIN_USERNAME` is
omitted, it resets the first admin account.

## Paystack checkout

Paystack hosted checkout is available alongside the existing manual payment
workflow. Only one gateway is active at a time; the owner selects it in Admin
→ Payment settings. Manual payment remains the default. To enable Paystack,
set `PAYSTACK_SECRET_KEY` to a Paystack test or live secret key and
`PUBLIC_BASE_URL` to the public HTTPS origin of the site (no path or trailing
route). For local development, copy `.env.example` to `.env`; `npm start`
loads that ignored local file. Never commit `.env` or place the secret key in
frontend code. The public key is not needed for hosted checkout.

When Paystack is active, customers provide an email and are redirected to
Paystack Checkout. The server verifies the transaction reference, KES currency,
and amount with Paystack, then waits for an administrator to approve the
booking. The callback endpoint
is `${PUBLIC_BASE_URL}/api/paystack/callback`; configure
`${PUBLIC_BASE_URL}/api/paystack/webhook` in the Paystack dashboard for
server-to-server completion if a customer closes the checkout before returning.
Set the dashboard's webhook signing secret in `PAYSTACK_WEBHOOK_SECRET`.
Pending Paystack checkouts are periodically verified; seats are released only
when Paystack reports a failed or abandoned transaction, so an unresolved
payment cannot lose its seat allocation. For test checkout, use a `sk_test_...` key. For live checkout after Paystack
has approved the business, use a `sk_live_...` key together with
`PAYSTACK_LIVE_MODE=true`, an HTTPS `PUBLIC_BASE_URL`, and the live webhook
signing secret. Live mode is deliberately gated so a live key cannot be
accidentally activated without the explicit switch.

## Database and uploaded photos

The app uses SQLite directly, so no separate database service or connection
string is needed. It creates `data/talanta.sqlite` on first start. Set
`DATABASE_PATH` to put it on a persistent host volume. Seating-area photographs
are stored in `data/uploads`; set `UPLOADS_PATH` when the database and photos
use different persistent paths. The upload endpoint accepts JPEG, PNG, and
WebP files up to 5 MB.

Database changes use versioned, transactional migrations. Fresh databases start
without a pre-filled event, category, area, price, photograph, or seat inventory.
Only the owner/super administrator configures those values; no category, level
assignment, area, price, photo, or seat numbering is populated automatically.
Existing payment settings, customers, bookings, and manual payment records are
preserved during migrations. An untouched
legacy demo event is removed, while modified or used event data is retained.
Back up the SQLite database and upload directory before deploying schema changes.

## Ticketing workflow

1. Sign in at `/admin.html` as the owner/super administrator.
2. Create and publish an event. Add categories manually (suggested names include
   VIP, Platinum, Gold, Silver, Bronze, Regular, and Economy), then assign each
   category and one of the three fixed levels to each manually created area.
   Enter the area capacity, price in KSh, sale status, and display order yourself.
3. Upload and preview an area photograph, optionally crop/resize it, reuse an
   earlier upload, or paste a public HTTPS image address. Pasted images display
   as photos and do not link to their source website. Original uploads are
   retained when a crop or replacement is saved.
4. Configure rows and seats individually or generate verified row ranges. Each
   area has an administrator-defined capacity; duplicate seats and capacity overruns are
   rejected. Newly generated seats start available.
5. Set an area to “On sale” when its inventory is ready. Customers browse areas
   grouped by Level 1, Level 2, and Level 3, then choose seats. Seat records are
   retrieved in pages rather than loaded all at once.
6. The server validates availability and creates a 10-minute reservation.
7. With manual payment active, a submitted reference becomes a booking awaiting
   verification by an administrator; approval confirms it. With Paystack active,
   the server first verifies successful payment directly with Paystack, then
   holds the booking for administrator approval.
8. Customers receive a private ticket link after checkout. Manual bookings
   display one QR ticket per seat after an administrator approves payment;
   Paystack bookings display tickets after successful server verification and
   administrator approval.
   Customers can print tickets from that private link. There is no email
   delivery configured. Existing confirmed bookings can receive a new private
   link from the Bookings panel; generating one invalidates any earlier link.

The public API derives prices from the event seating data. It does not trust
browser-submitted prices or availability. Seat reservations and active booking
allocations are protected by SQLite transactions and uniqueness constraints.
The dashboard reports total, available, reserved, sold, and unavailable seats.
The inventory supports approximately 60,000 seats, with database indexes,
bounded pages, and generation batches of up to 10,000 seats.

## Manual M-Pesa payment

Checkout displays the existing M-Pesa settings and accepts a transaction
reference for manual verification. Copy buttons use those current settings.
Submissions are not automatically verified by M-Pesa, and submitting a
reference does not confirm payment or issue a ticket. An administrator can
approve or decline references. Once approved, the customer's private ticket
link displays a QR code for each seat. Existing payment records remain in SQLite.

The owner may optionally enter and explicitly enable alternative international
payment instructions. This option is disabled by default, does not add a
payment provider or automated payment integration, and uses the same pending
manual-review workflow. Customers can book with an international phone number
using the country calling-code selector, or use an email address. Customer
ticket prices remain in KSh; foreign-currency estimates are not shown.

## Contact, enquiries, and visit information

The public email link uses `TalantasportsStadia@gmail.com` with the subject
`Talanta Sports City Enquiry`. The enquiry form validates and stores messages
for owner review; no outbound email delivery is configured or claimed. The
owner can manage contact-option visibility, public WhatsApp/Telegram links,
support information, visitor information, and enquiry statuses from the
dashboard. Keep private phone numbers and usernames out of public contact
links; only configure links intended for public use.

“Plan Your Visit to Kenya” reads stadium location, directions, accommodation,
and visitor guidance from owner-managed settings. The visa information link
points to the official Kenya eTA website. Accommodation and visitor guidance
may be left blank until the owner enters confirmed information.

## Hosting and security

## Install as an app

The hosted site is a Progressive Web App (PWA). It must be served over HTTPS
(localhost is allowed for local testing). Open the public site, wait for the
page to load, then use the browser's install control:

- Chrome or Edge on Windows: open the browser menu and choose "Install app" or
  "Install Talanta".
- Chrome or Edge on Android: open the browser menu and choose "Install app" or
  "Add to Home screen".
- Safari on iPhone or iPad: tap Share, then "Add to Home Screen".

The app uses a standalone window, supports offline loading of cached public
pages, and is identified by the Talanta app icon. Ticket availability,
checkout, bookings, and administrator operations still require a network
connection. PWA installation does not make SQLite or uploaded photos persistent;
continue to use the persistent storage settings described below.

## Browser notifications

Notification support requires HTTPS and VAPID keys. Generate keys locally with:

```powershell
npx web-push generate-vapid-keys
```

Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` in the host's
private environment settings. `VAPID_SUBJECT` should be a mailto address or
the public HTTPS origin. Never expose the private key in frontend code.

Visitors can enable notifications from the floating notification button.
They receive published-event and event-update notifications. Administrators
and staff who enable notifications while signed in receive new-payment and
payment-verification alerts. After payment approval, a private ticket
subscription receives an alert that the tickets are available. Customers
must enable notifications while the private ticket link is open, or use the
notification button on that page; browser notification permission is also
required.

Only the owner/super administrator can manage events, seating inventory,
contact settings, visitor information, payment settings, and enquiry messages.
Existing staff can continue to view booking operations and payment references,
but cannot approve payments or confirm bookings.

No email delivery provider, WhatsApp/Telegram destination, alternative payment
method, or exchange-rate service is configured automatically. Configure only
services and public contact links the owner has verified.

Use a Node.js host running Node.js 22.13 or newer, with HTTPS and persistent
writable storage. For Render or Railway, connect the GitHub repository, use
`npm start` as the start command, and set the service's Node version to at least
22.13. Configure a persistent disk/volume and set `DATABASE_PATH` and
`UPLOADS_PATH` to paths on that volume (for example
`/var/data/talanta.sqlite` and `/var/data/uploads` on Render, or
`/data/talanta.sqlite` and `/data/uploads` on Railway when the volume is mounted
at `/data`). Do not use an ephemeral filesystem for the SQLite database or
uploaded photos: redeployments or restarts can erase them. Free web-service
tiers may have ephemeral filesystems or sleep when idle; check the host's
current plan limits before using one for live ticket sales.

Set `PUBLIC_BASE_URL` to the public HTTPS origin so ticket QR codes open the
correct verification page; this is also required for Paystack callbacks. Set a
unique `ADMIN_PASSWORD` through the host's private environment/secret settings
before the first database initialization; never copy a real password into
README, HTML, or JavaScript. For Paystack, also set the test secret key and
webhook signing secret in the private environment settings. Admin sessions use
HttpOnly, SameSite cookies and CSRF-protected write requests. Staff and
administrator accounts use separate roles. Back up the SQLite database and
uploaded photographs securely.
