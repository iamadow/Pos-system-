# BAFANA TUCKSHOP POS

A responsive point-of-sale and grocery inventory application for BAFANA TUCKSHOP. The browser UI is served from `public/`. `api/[...path].mjs` provides Vercel serverless API routes, and `db/schema.sql` defines the production PostgreSQL schema. Production data uses Neon PostgreSQL; local `npm start` development continues to use SQLite.

## Deploy to Vercel

1. Push this project to a GitHub repository and import it in Vercel. Use the repository root as the project root and Node.js 22.x. No build command is required; the `public/` assets and `api/` functions are deployed directly.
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

Open <http://localhost:3000>. The local SQLite database is stored in `data/bafana.sqlite`; set `DATABASE_PATH` to choose another location.

## Included workflows

- One-time administrator setup, sign-in, sign-out and role-checked API access.
- Live dashboard from saved sales, inventory, expenses and credit; no demo transactions.
- Product catalogue, barcode/SKU search, low-stock flags and opening stock.
- Stock receiving, supplier invoice references, recorded costs and inventory movements.
- POS checkout with barcode-wedge USB scanners, multi-line baskets, split cash/card/EFT/customer-credit payments, change, printable receipts and idempotent retry protection.
- On-demand phone camera scanning in product entry, stock receiving and POS checkout on HTTPS browsers that implement the Barcode Detection API. Camera access is requested only after tapping Scan; USB barcode scanners and manual barcode entry remain available.
- Customer records, account limits, append-only credit ledger, partial payments and payment receipts.
- Expense records and date-filtered daily revenue, product cost and gross-profit reporting.
- Administrative expense, credit-book, supplier, sales-report and product-cost restrictions for cashier accounts.

## Database notes

PostgreSQL checkout and stock receiving use database functions so inventory, payments, credit ledger entries and audit events are committed atomically. Sale and credit-payment retries use idempotency keys. Sale item names, prices and costs are snapshotted for historical accuracy.

The local SQLite database and hosted Neon database are separate. Existing local business data is not automatically copied to Neon; import real catalogue data only after reviewing it. Do not use the example/test data in production.

This is the initial operational release, not the complete requested roadmap. Employee invitations/password resets, cash-register shifts, purchase orders and supplier balances, VAT configuration, quotations/PDF export, barcode labels, database backup/restore UI, and broader analytics/notifications remain future work. Phone camera scanning needs HTTPS, camera permission, and a browser with the Barcode Detection API; use the USB scanner or type the barcode if that browser doesn't provide it. No live competitor pricing is fetched.

## Tests

```sh
npm test
```

The tests use temporary SQLite databases and do not touch the live store database.
