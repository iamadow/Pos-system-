import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scryptSync } from "node:crypto";
import { createAppServer } from "../server.mjs";

async function withServer(run) {
  const directory = await mkdtemp(join(tmpdir(), "bafana-pos-"));
  const server = createAppServer({ dbPath: join(directory, "test.sqlite") });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const client = (initialCookie = "") => {
    let cookie = initialCookie;
    return {
      async request(path, { method = "GET", body, headers = {} } = {}) {
        const response = await fetch(`${origin}/api${path}`, {
          method,
          headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}), ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const setCookie = response.headers.get("set-cookie");
        if (setCookie) cookie = setCookie.split(";")[0];
        return { status: response.status, body: await response.json(), get cookie() { return cookie; } };
      },
      get cookie() { return cookie; },
    };
  };
  try { await run({ server, client }); }
  finally {
    await new Promise((resolve) => server.close(resolve));
    server.database.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test("initial setup is one-time and credentials create an authenticated administrator", async () => {
  await withServer(async ({ client }) => {
    const browser = client();
    const initial = await browser.request("/session");
    assert.equal(initial.body.setupRequired, true);
    const weak = await browser.request("/setup", { method: "POST", body: { username: "owner", displayName: "Owner", password: "short" } });
    assert.equal(weak.status, 400);
    const setup = await browser.request("/setup", { method: "POST", body: { username: "owner", displayName: "Store Owner", password: "long-unique-password" } });
    assert.equal(setup.status, 201);
    assert.equal(setup.body.user.role, "admin");
    assert.ok(browser.cookie);
    assert.equal((await browser.request("/session")).body.authenticated, true);
    assert.equal((await browser.request("/setup", { method: "POST", body: { username: "other", displayName: "Other", password: "another-unique-password" } })).status, 409);
    const anonymous = client();
    let invalidLogin;
    for (let attempt = 0; attempt < 8; attempt++) {
      invalidLogin = await anonymous.request("/login", { method: "POST", body: { username: "owner", password: "bad-password" } });
    }
    assert.equal(invalidLogin.status, 401);
    assert.equal((await anonymous.request("/login", { method: "POST", body: { username: "owner", password: "bad-password" } })).status, 429);
  });
});

test("production startup requires an explicit database path", () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousDatabasePath = process.env.DATABASE_PATH;
  process.env.NODE_ENV = "production";
  delete process.env.DATABASE_PATH;
  try {
    assert.throws(() => createAppServer(), /DATABASE_PATH is required in production/);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
  }
});

test("an initialized store cannot silently start with an empty database", async () => {
  const directory = await mkdtemp(join(tmpdir(), "bafana-pos-"));
  try {
    await writeFile(join(directory, ".bafana-store-initialized"), "Initialized for test\n");
    assert.throws(
      () => createAppServer({ dbPath: join(directory, "missing.sqlite") }),
      /Refusing to start a blank store/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("product images are saved, editable, and restricted to small raster images", async () => {
  await withServer(async ({ client, server }) => {
    const owner = client();
    await owner.request("/setup", { method: "POST", body: { username: "owner", displayName: "Owner", password: "long-unique-password" } });
    const imageData = `data:image/png;base64,${Buffer.from("sample-image").toString("base64")}`;
    const created = await owner.request("/products", { method: "POST", body: {
      name: "Product with image", sellingPrice: 3, imageData,
    } });
    assert.equal(created.status, 201);
    const imageUrl = created.body.product.image_url;
    assert.ok(imageUrl);
    const list = await owner.request("/products");
    assert.equal(list.body.products[0].image_url, imageUrl);
    const image = await fetch(`http://127.0.0.1:${server.address().port}${imageUrl}`, {
      headers: { Cookie: owner.cookie },
    });
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from("sample-image"));
    const updated = await owner.request(`/products/${created.body.product.id}`, {
      method: "PATCH", body: { imageData: "" },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.product.image_url, null);
    const invalid = await owner.request("/products", { method: "POST", body: {
      name: "Invalid image", sellingPrice: 3, imageData: "data:image/svg+xml;base64,PHN2Zz4=",
    } });
    assert.equal(invalid.status, 400);
  });
});

test("public price checker allows barcode lookups without login and exposes no stock or cost", async () => {
  await withServer(async ({ client, server }) => {
    const owner = client();
    await owner.request("/setup", { method: "POST", body: { username: "owner", displayName: "Owner", password: "long-unique-password" } });
    await owner.request("/products", { method: "POST", body: {
      name: "Rice 2kg", barcode: "6001234567890", sellingPrice: 42.5, purchasePrice: 31, stockQuantity: 9,
    } });
    const publicClient = client();
    const lookup = await publicClient.request("/public/price-check?barcode=6001234567890");
    assert.equal(lookup.status, 200);
    assert.deepEqual(lookup.body, { product: { name: "Rice 2kg", price_cents: 4250 } });
    assert.equal((await publicClient.request("/products")).status, 401);
    assert.equal((await publicClient.request("/public/price-check?barcode=6000000000000")).status, 404);
    assert.equal((await publicClient.request("/public/price-check")).status, 400);
    const page = await fetch(`http://127.0.0.1:${server.address().port}/price-check`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /BAFANA TUCKSHOP/);
  });
});

test("sales and receiving update inventory atomically; cash change is returned", async () => {
  await withServer(async ({ client }) => {
    const owner = client();
    await owner.request("/setup", { method: "POST", body: { username: "owner", displayName: "Owner", password: "long-unique-password" } });
    const created = await owner.request("/products", { method: "POST", body: {
      name: "Maize meal 2.5kg", barcode: "600100000001", category: "Groceries",
      purchasePrice: 8, sellingPrice: 12.5, stockQuantity: 3, minimumStock: 2,
    } });
    assert.equal(created.status, 201);
    const productId = created.body.product.id;
    const saleRequest = { method: "POST", headers: { "Idempotency-Key": "sale-test-idem-key-0001" }, body: {
      items: [{ productId, quantity: 2 }], payments: [{ method: "cash", amount: 30 }],
    } };
    assert.equal((await owner.request("/sales", { method: "POST", body: saleRequest.body })).status, 400);
    const sale = await owner.request("/sales", saleRequest);
    assert.equal(sale.status, 201);
    assert.equal(sale.body.sale.total_cents, 2500);
    assert.equal(sale.body.sale.change_cents, 500);
    assert.equal((await owner.request("/products")).body.products[0].stock_qty, 1);
    const duplicateSale = await owner.request("/sales", saleRequest);
    assert.equal(duplicateSale.status, 200);
    assert.equal(duplicateSale.body.duplicate, true);
    assert.equal(duplicateSale.body.sale.reference, sale.body.sale.reference);
    assert.equal((await owner.request("/products")).body.products[0].stock_qty, 1);
    const insufficient = await owner.request("/sales", { method: "POST", headers: { "Idempotency-Key": "sale-test-idem-key-0002" }, body: {
      items: [{ productId, quantity: 2 }], payments: [{ method: "card", amount: 25 }],
    } });
    assert.equal(insufficient.status, 409);
    assert.equal((await owner.request("/products")).body.products[0].stock_qty, 1);
    const receipt = await owner.request("/receivings", { method: "POST", body: {
      supplierName: "Local Wholesaler", invoiceNumber: "INV-77",
      items: [{ productId, quantity: 5, purchasePrice: 9, sellingPrice: 13 }],
    } });
    assert.equal(receipt.status, 201);
    const product = (await owner.request("/products")).body.products[0];
    assert.equal(product.stock_qty, 6);
    assert.equal(product.cost_cents, 900);
    assert.equal(product.price_cents, 1300);
    const splitSale = await owner.request("/sales", { method: "POST", headers: { "Idempotency-Key": "sale-test-idem-key-0003" }, body: {
      items: [{ productId, quantity: 1 }],
      payments: [{ method: "card", amount: 5 }, { method: "cash", amount: 10 }],
    } });
    assert.equal(splitSale.status, 201);
    assert.equal(splitSale.body.sale.change_cents, 200);
    assert.equal((await owner.request("/products")).body.products[0].stock_qty, 5);
  });
});

test("customer credit ledger supports a sale and partial payment without replacing history", async () => {
  await withServer(async ({ client }) => {
    const owner = client();
    await owner.request("/setup", { method: "POST", body: { username: "owner", displayName: "Owner", password: "long-unique-password" } });
    const product = await owner.request("/products", { method: "POST", body: {
      name: "Cooking oil", purchasePrice: 10, sellingPrice: 20, stockQuantity: 10,
    } });
    const customer = await owner.request("/customers", { method: "POST", body: {
      name: "Thandi Mokoena", phone: "073 000 0000", creditLimit: 100,
    } });
    const customerId = customer.body.customer.id;
    const sale = await owner.request("/sales", { method: "POST", headers: { "Idempotency-Key": "sale-credit-idem-0001" }, body: {
      customerId, items: [{ productId: product.body.product.id, quantity: 2 }],
      payments: [{ method: "credit", amount: 40 }], dueDate: "2025-01-31",
    } });
    assert.equal(sale.status, 201);
    let accounts = await owner.request("/credit");
    assert.equal(accounts.body.accounts[0].balance_cents, 4000);
    assert.equal(accounts.body.accounts[0].overdue_since, "2025-01-31");
    assert.equal((await owner.request(`/customers/${customerId}/payments`, {
      method: "POST", body: { amount: 15, method: "eft" },
    })).status, 400);
    const paymentRequest = { method: "POST", headers: { "Idempotency-Key": "payment-test-key-0001" }, body: { amount: 15, method: "eft" } };
    const payment = await owner.request(`/customers/${customerId}/payments`, paymentRequest);
    assert.equal(payment.status, 201);
    assert.equal(payment.body.balance_cents, 2500);
    const duplicate = await owner.request(`/customers/${customerId}/payments`, paymentRequest);
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true);
    assert.equal(duplicate.body.reference, payment.body.reference);
    accounts = await owner.request("/credit");
    assert.equal(accounts.body.accounts[0].overdue_since, "2025-01-31");
    const finalPayment = await owner.request(`/customers/${customerId}/payments`, {
      method: "POST", headers: { "Idempotency-Key": "payment-test-key-0003" }, body: { amount: 25, method: "cash" },
    });
    assert.equal(finalPayment.body.balance_cents, 0);
    const repeated = await owner.request(`/customers/${customerId}/payments`, {
      method: "POST", headers: { "Idempotency-Key": "payment-test-key-0002" }, body: { amount: 30, method: "cash" },
    });
    assert.equal(repeated.status, 409);
    accounts = await owner.request("/credit");
    assert.equal(accounts.body.accounts[0].balance_cents, 0);
    assert.equal(accounts.body.accounts[0].overdue_since, null);
  });
});

test("cashier access does not expose administrative costs or financial modules", async () => {
  await withServer(async ({ server, client }) => {
    const owner = client();
    await owner.request("/setup", { method: "POST", body: { username: "owner", displayName: "Owner", password: "long-unique-password" } });
    const salt = "cashier-test-salt";
    const hash = `${salt}:${scryptSync("cashier-password-123", salt, 64).toString("hex")}`;
    server.database.prepare("INSERT INTO users (username,display_name,password_hash,role) VALUES (?,?,?,'cashier')")
      .run("cashier", "Till Operator", hash);
    const cashier = client();
    assert.equal((await cashier.request("/login", { method: "POST", body: { username: "cashier", password: "cashier-password-123" } })).status, 200);
    const product = await owner.request("/products", { method: "POST", body: { name: "Milk", purchasePrice: 8, sellingPrice: 12, stockQuantity: 3 } });
    const items = await cashier.request("/products");
    assert.equal("cost_cents" in items.body.products[0], false);
    assert.equal((await cashier.request("/credit")).status, 403);
    assert.equal((await cashier.request("/expenses")).status, 403);
    assert.equal((await cashier.request("/reports/sales")).status, 403);
    assert.equal((await cashier.request("/products", { method: "POST", body: { name: "Restricted", sellingPrice: 1 } })).status, 403);
    assert.ok(product.body.product);
  });
});
