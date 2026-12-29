# BAFANA TUCKSHOP POS

A responsive point-of-sale and grocery inventory application for BAFANA TUCKSHOP. The browser UI is served from `public/`. Render runs the standalone Node server with SQLite on a persistent disk; `api/[...path].mjs` and `db/schema.sql` provide the separate Vercel/Neon deployment.

## Deploy on Render

The included [`render.yaml`](render.yaml) Blueprint runs the persistent Node server with SQLite on a Render persistent disk. The POS server, its session auth, and all stock/payment transactions use this SQLite database; the Vercel/Neon API is not used by this Render deployment.

1. For a new Render service, choose **New → Blueprint**, connect `iamadow/Pos-system-`, and select the `main` branch. For an existing service, update its disk and environment settings instead of creating a duplicate service.
2. Review and apply the Blueprint for a new service. It creates a Node web service and mounts a 1 GB persistent disk at `/var/data`.
3. Persistent disks require a paid Render web service. Keep the disk mounted at `/var/data` and `DATABASE_PATH=/var/data/bafana.sqlite`. For an existing Render service, confirm the disk and environment variable are attached in the service dashboard; adding this Blueprint to GitHub does not automatically repair an existing service's storage.
4. Wait for the service health check to pass, then open its `onrender.com` URL. Create the first admin account once; later visits should show sign-in and the same saved products.
5. Add the real product catalogue and opening stock. No demonstration transactions are seeded.

The Render service builds with `npm ci && npm run build` and starts with `node server.mjs`. It binds to Render's `PORT`, enables secure session cookies in production, and serves the bundled browser app and API from the same origin. Production startup now refuses to use the default local database path, and a marker on the disk prevents an already-initialized store from silently showing first-time setup if its database is missing. Phone camera scanning needs HTTPS; Render provides HTTPS for its hosted service.

If the setup screen unexpectedly reappears or deployment fails after applying this fix, stop and verify the persistent disk mount and `DATABASE_PATH` before creating another account. Do not remove the disk or change its mount path unless you are intentionally migrating the SQLite database first. The guard prevents future silent resets; it cannot recreate products already lost from an ephemeral disk. Check for an existing Render disk/database backup or recover the old SQLite file before initializing a replacement store.

To deploy updates, push to the connected branch; Render builds and deploys from GitHub. Set up regular backups of the persistent disk/database.

## Deploy to Vercel

1. Push this project to a GitHub repository and import it in Vercel. Use the repository root as the project root and Node.js 22.x. Vercel builds the bundled browser app into `dist/` and deploys the `api/` functions.
2. Create a PostgreSQL database in Neon. In the Neon SQL Editor, run the complete contents of [`db/schema.sql`](db/schema.sql) against the production database before opening the application.
3. In Vercel → Project → Settings → Environment Variables, set `DATABASE_URL` to the Neon connection string. Add it for Production and Preview (and Development if using Vercel CLI). Keep the value private; do not commit it to source control.
4. Deploy or redeploy. On the first visit, create the store administrator using the one-time setup screen. Setup is disabled after the first admin is created.
5. Before using the live till, sign in and add the real catalogue, prices, and opening stock. No sample transactions are inserted.

Vercel CLI development uses the production-style PostgreSQL functions:

```sh
npx vercel login
npx vercel link
npx vercel env pull .env.local
npx vercel dev
```

Keep `.env.local` private and never commit it. The plain `npm start` command is the standalone local SQLite server, not the Vercel/PostgreSQL runtime.

## Local SQLite development

Requires Node.js 22.5 or newer.

```sh
npm start
```

Open <http://localhost:3000>. The local SQLite database is stored in `data/bafana.sqlite`; set `DATABASE_PATH` to choose another location. `npm start` builds the frontend bundle first.

## Included workflows

- One-time administrator setup, sign-in, sign-out and role-checked API access.
- Live dashboard from saved sales, inventory, expenses and credit; no demo transactions.
- Product catalogue with JPEG/PNG/WebP product images (up to 512 KB), barcode/SKU search, low-stock flags and opening stock.
- Stock receiving, supplier invoice references, recorded costs and inventory movements.
- POS checkout with barcode-wedge USB scanners, multi-line baskets, split cash/card/EFT/customer-credit payments, change, printable receipts and idempotent retry protection.
- Public staff price checker at `/price-check`: exact barcode scans or manual entry show the product name and selling price without login, stock/cost access, or checkout.
- On-demand phone camera scanning in product entry, stock receiving, POS checkout and the public price checker using the bundled ZXing decoder, including browsers without the native Barcode Detection API. Camera access is requested only after tapping Scan; USB barcode scanners and manual barcode entry remain available.
- Customer records, account limits, append-only credit ledger, partial payments and payment receipts.
- Expense records and date-filtered daily revenue, product cost and gross-profit reporting.
- Administrative expense, credit-book, supplier, sales-report and product-cost restrictions for cashier accounts.

## Database notes

PostgreSQL checkout and stock receiving use database functions so inventory, payments, credit ledger entries and audit events are committed atomically. Sale and credit-payment retries use idempotency keys. Sale item names, prices and costs are snapshotted for historical accuracy.

The local SQLite database and hosted Neon database are separate. Existing local business data is not automatically copied to Neon; import real catalogue data only after reviewing it. Do not use the example/test data in production.

This is the initial operational release, not the complete requested roadmap. Employee invitations/password resets, cash-register shifts, purchase orders and supplier balances, VAT configuration, quotations/PDF export, barcode labels, database backup/restore UI, and broader analytics/notifications remain future work. Phone camera scanning needs HTTPS and camera permission; allow camera access for the site. No live competitor pricing is fetched.

## Tests

```sh
npm test
```

The tests use temporary SQLite databases and do not touch the live store database.
