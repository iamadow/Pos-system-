import { createServer } from "node:http";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const publicDir = join(root, "dist");
const cookieName = "bafana_session";
const sessionDays = 7;

export function createAppServer(options = {}) {
  if (process.env.NODE_ENV === "production" && !process.env.DATABASE_PATH && !options.dbPath) {
    throw new Error("DATABASE_PATH is required in production. Set it to a file on Render's persistent disk to protect store data.");
  }
  const dbPath = options.dbPath || process.env.DATABASE_PATH || join(root, "data", "bafana.sqlite");
  const storeMarker = join(dirname(dbPath), ".bafana-store-initialized");
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  const loginAttempts = new Map();
  const publicPriceChecks = new Map();
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','cashier')),
      active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, barcode TEXT UNIQUE, sku TEXT UNIQUE,
      category TEXT NOT NULL DEFAULT 'Uncategorised', brand TEXT NOT NULL DEFAULT '',
      cost_cents INTEGER NOT NULL DEFAULT 0 CHECK(cost_cents >= 0),
      price_cents INTEGER NOT NULL CHECK(price_cents >= 0), wholesale_cents INTEGER,
      stock_qty INTEGER NOT NULL DEFAULT 0 CHECK(stock_qty >= 0),
      min_stock INTEGER NOT NULL DEFAULT 5 CHECK(min_stock >= 0), supplier TEXT NOT NULL DEFAULT '',
      expires_on TEXT, image_data TEXT, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL, email TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '', account_number TEXT NOT NULL UNIQUE,
      credit_limit_cents INTEGER NOT NULL DEFAULT 0 CHECK(credit_limit_cents >= 0),
      active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, contact_person TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sales (
      id INTEGER PRIMARY KEY, reference TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL REFERENCES users(id),
      customer_id INTEGER REFERENCES customers(id), total_cents INTEGER NOT NULL,
      discount_cents INTEGER NOT NULL DEFAULT 0, change_cents INTEGER NOT NULL DEFAULT 0,
      idempotency_key TEXT UNIQUE, request_fingerprint TEXT,
      status TEXT NOT NULL DEFAULT 'completed',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sale_items (
      id INTEGER PRIMARY KEY, sale_id INTEGER NOT NULL REFERENCES sales(id),
      product_id INTEGER REFERENCES products(id), product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity > 0), unit_price_cents INTEGER NOT NULL,
      unit_cost_cents INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sale_payments (
      id INTEGER PRIMARY KEY, sale_id INTEGER NOT NULL REFERENCES sales(id),
      method TEXT NOT NULL CHECK(method IN ('cash','card','eft','credit')),
      amount_cents INTEGER NOT NULL CHECK(amount_cents >= 0), reference TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS credit_ledger (
      id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id),
      sale_id INTEGER REFERENCES sales(id), payment_reference TEXT,
      entry_type TEXT NOT NULL CHECK(entry_type IN ('purchase','payment')),
      amount_cents INTEGER NOT NULL CHECK(amount_cents > 0), due_date TEXT,
      payment_method TEXT, request_key TEXT UNIQUE,
      reference TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS stock_receivings (
      id INTEGER PRIMARY KEY, reference TEXT NOT NULL UNIQUE, supplier_id INTEGER REFERENCES suppliers(id),
      supplier_name TEXT NOT NULL DEFAULT '', invoice_number TEXT NOT NULL DEFAULT '',
      user_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS receiving_items (
      id INTEGER PRIMARY KEY, receiving_id INTEGER NOT NULL REFERENCES stock_receivings(id),
      product_id INTEGER NOT NULL REFERENCES products(id), quantity INTEGER NOT NULL,
      unit_cost_cents INTEGER NOT NULL, unit_price_cents INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS inventory_movements (
      id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id),
      user_id INTEGER NOT NULL REFERENCES users(id), movement_type TEXT NOT NULL,
      quantity_delta INTEGER NOT NULL, reference TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY, reference TEXT NOT NULL UNIQUE, description TEXT NOT NULL,
      category TEXT NOT NULL, amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
      payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','card','eft')),
      user_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
      action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL DEFAULT '',
      details TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_sales_created ON sales(created_at);
    CREATE INDEX IF NOT EXISTS idx_credit_customer ON credit_ledger(customer_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_products_status ON products(status);
  `);
  const productColumns = db.prepare("PRAGMA table_info(products)").all().map((column) => column.name);
  if (!productColumns.includes("image_data")) db.exec("ALTER TABLE products ADD COLUMN image_data TEXT");
  const hasUsers = Boolean(db.prepare("SELECT 1 FROM users LIMIT 1").get());
  if (existsSync(storeMarker) && !hasUsers) {
    db.close();
    throw new Error(`The persistent store marker exists but no administrator is present in ${dbPath}. Refusing to start a blank store; restore the database from backup.`);
  }
  if (hasUsers && !existsSync(storeMarker)) {
    writeFileSync(storeMarker, `Initialized ${new Date().toISOString()}\n`, { flag: "wx" });
  }
  const creditColumns = db.prepare("PRAGMA table_info(credit_ledger)").all().map((column) => column.name);
  if (!creditColumns.includes("payment_method")) db.exec("ALTER TABLE credit_ledger ADD COLUMN payment_method TEXT");
  if (!creditColumns.includes("request_key")) db.exec("ALTER TABLE credit_ledger ADD COLUMN request_key TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_request_key ON credit_ledger(request_key) WHERE request_key IS NOT NULL");
  const saleColumns = db.prepare("PRAGMA table_info(sales)").all().map((column) => column.name);
  if (!saleColumns.includes("change_cents")) db.exec("ALTER TABLE sales ADD COLUMN change_cents INTEGER NOT NULL DEFAULT 0");
  if (!saleColumns.includes("idempotency_key")) db.exec("ALTER TABLE sales ADD COLUMN idempotency_key TEXT");
  if (!saleColumns.includes("request_fingerprint")) db.exec("ALTER TABLE sales ADD COLUMN request_fingerprint TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_idempotency_key ON sales(idempotency_key) WHERE idempotency_key IS NOT NULL");

  const hashToken = (token) => createHash("sha256").update(token).digest("hex");
  const passwordHash = (password, salt = randomBytes(16).toString("hex")) =>
    `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
  const dummyPasswordHash = passwordHash(randomBytes(32).toString("hex"));
  const passwordMatches = (password, stored) => {
    const [salt, expected] = stored.split(":");
    const actual = scryptSync(password, salt, 64);
    const expectedBuffer = Buffer.from(expected, "hex");
    return expectedBuffer.length === actual.length && timingSafeEqual(actual, expectedBuffer);
  };
  const newRef = (prefix) => `${prefix}-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(3).toString("hex").toUpperCase()}`;
  const safeUser = (row) => row && ({ id: row.id, username: row.username, displayName: row.display_name, role: row.role });
  const productData = (row) => {
    const { image_data: imageData, ...product } = row;
    const version = imageData ? createHash("sha256").update(imageData).digest("hex").slice(0, 12) : "";
    return { ...product, image_url: imageData ? `/api/products/${row.id}/image?v=${version}` : null };
  };
  const audit = (userId, action, entity, entityId = "", details = "") =>
    db.prepare("INSERT INTO audit_log (user_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?)")
      .run(userId, action, entity, String(entityId), details);

  function json(res, status, data, headers = {}) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
    res.end(JSON.stringify(data));
  }

  async function body(req) {
    let text = "";
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 1_000_000) throw Object.assign(new Error("Request body is too large."), { status: 413 });
    }
    try { return text ? JSON.parse(text) : {}; }
    catch { throw Object.assign(new Error("Request body must be valid JSON."), { status: 400 }); }
  }

  function requireString(value, label, max = 160) {
    if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
      throw Object.assign(new Error(`${label} is required and must be shorter than ${max + 1} characters.`), { status: 400 });
    }
    return value.trim();
  }
  function requireIdempotencyKey(req) {
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || key.length < 16 || key.length > 100) {
      throw Object.assign(new Error("A unique Idempotency-Key is required for this transaction."), { status: 400 });
    }
    return key;
  }
  function fingerprint(value) {
    const canonical = (item) => Array.isArray(item) ? item.map(canonical)
      : item && typeof item === "object" ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, canonical(item[key])]))
        : item;
    return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
  }
  function replaySale(key, digest) {
    const existing = db.prepare("SELECT * FROM sales WHERE idempotency_key=?").get(key);
    if (!existing) return null;
    if (existing.request_fingerprint !== digest) {
      throw Object.assign(new Error("This sale key was already used for a different checkout."), { status: 409 });
    }
    const items = db.prepare("SELECT product_name name,quantity,unit_price_cents FROM sale_items WHERE sale_id=?").all(existing.id);
    return { id: existing.id, reference: existing.reference, total_cents: existing.total_cents,
      subtotal_cents: existing.total_cents + existing.discount_cents, change_cents: existing.change_cents, items };
  }
  function optionalDate(value, label) {
    if (value == null || value === "") return null;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw Object.assign(new Error(`${label} must be a valid date in YYYY-MM-DD format.`), { status: 400 });
    }
    const parsed = new Date(`${value}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
      throw Object.assign(new Error(`${label} must be a valid date in YYYY-MM-DD format.`), { status: 400 });
    }
    return value;
  }
  function integer(value, label, { min = 0, max = 100_000_000 } = {}) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw Object.assign(new Error(`${label} must be a whole number between ${min} and ${max}.`), { status: 400 });
    }
    return value;
  }
  function cents(value, label, { min = 0 } = {}) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > 1_000_000_000) {
      throw Object.assign(new Error(`${label} must be a valid amount.`), { status: 400 });
    }
    return Math.round(value * 100);
  }
  function adminOnly(user) {
    if (user.role !== "admin") throw Object.assign(new Error("Administrator access is required."), { status: 403 });
  }
  function transaction(action) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  function requireProduct(id) {
    const product = db.prepare("SELECT * FROM products WHERE id = ? AND status = 'active'").get(Number(id));
    if (!product) throw Object.assign(new Error("Product not found."), { status: 404 });
    return product;
  }
  function productImage(value) {
    if (value == null || value === "") return null;
    if (typeof value !== "string" || value.length > 700_000) {
      throw Object.assign(new Error("Product image must be 512 KB or smaller."), { status: 400 });
    }
    const match = value.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match || Buffer.from(match[2], "base64").length > 512 * 1024) {
      throw Object.assign(new Error("Choose a JPEG, PNG or WebP image up to 512 KB."), { status: 400 });
    }
    return value;
  }
  function customerBalance(customerId) {
    return db.prepare(`SELECT COALESCE(SUM(CASE entry_type WHEN 'purchase' THEN amount_cents ELSE -amount_cents END),0) AS balance
      FROM credit_ledger WHERE customer_id = ?`).get(customerId).balance;
  }
  function currentUser(req) {
    const token = (req.headers.cookie || "").split(";").map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    if (!token) return null;
    const row = db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=? AND s.expires_at>? AND u.active=1`).get(hashToken(decodeURIComponent(token)), Date.now());
    return row || null;
  }
  function setSession(res, userId) {
    const token = randomBytes(32).toString("base64url");
    db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)")
      .run(hashToken(token), userId, Date.now() + sessionDays * 86400_000);
    res.setHeader("Set-Cookie", `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionDays * 86400}${process.env.NODE_ENV === "production" ? "; Secure" : ""}`);
  }
  function guardOrigin(req) {
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) {
      throw Object.assign(new Error("Cross-origin requests are not allowed."), { status: 403 });
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      if (url.pathname.startsWith("/api/")) {
        if (["POST", "PATCH", "DELETE"].includes(req.method)) guardOrigin(req);
        if (req.method === "GET" && url.pathname === "/api/public/price-check") {
          const barcode = (url.searchParams.get("barcode") || "").trim();
          if (!barcode || barcode.length > 128) return json(res, 400, { error: "Enter or scan a barcode." });
          const now = Date.now();
          const clientKey = createHash("sha256").update(req.socket.remoteAddress || "unknown").digest("hex");
          const attempts = publicPriceChecks.get(clientKey);
          if (attempts && attempts.until > now && attempts.count >= 60) {
            return json(res, 429, { error: "Too many price checks. Please wait a minute and try again." }, { "Retry-After": "60" });
          }
          publicPriceChecks.set(clientKey, attempts && attempts.until > now
            ? { count: attempts.count + 1, until: attempts.until }
            : { count: 1, until: now + 60_000 });
          if (publicPriceChecks.size > 10_000) {
            for (const [key, value] of publicPriceChecks) if (value.until <= now) publicPriceChecks.delete(key);
            if (publicPriceChecks.size > 10_000) publicPriceChecks.delete(publicPriceChecks.keys().next().value);
          }
          const product = db.prepare("SELECT name,price_cents FROM products WHERE barcode=? AND status='active'").get(barcode);
          if (!product) return json(res, 404, { error: "No active product matches that barcode." });
          return json(res, 200, { product: { name: product.name, price_cents: product.price_cents } });
        }
        if (req.method === "GET" && url.pathname === "/api/session") {
          const user = currentUser(req);
          return json(res, 200, { authenticated: Boolean(user), user: safeUser(user), setupRequired: !db.prepare("SELECT 1 FROM users LIMIT 1").get() });
        }
        if (req.method === "POST" && url.pathname === "/api/setup") {
          const input = await body(req);
          const username = requireString(input.username, "Username", 40).toLowerCase();
          const displayName = requireString(input.displayName, "Name", 100);
          if (typeof input.password !== "string" || input.password.length < 12 || input.password.length > 256) {
            return json(res, 400, { error: "Password must be at least 12 characters." });
          }
          const result = transaction(() => {
            if (db.prepare("SELECT 1 FROM users LIMIT 1").get()) {
              throw Object.assign(new Error("Initial setup has already been completed."), { status: 409 });
            }
            return db.prepare("INSERT INTO users (username,display_name,password_hash,role) VALUES (?,?,?,'admin')")
              .run(username, displayName, passwordHash(input.password));
          });
          setSession(res, Number(result.lastInsertRowid));
          writeFileSync(storeMarker, `Initialized ${new Date().toISOString()}\n`, { flag: "wx" });
          return json(res, 201, { user: safeUser(db.prepare("SELECT * FROM users WHERE id=?").get(Number(result.lastInsertRowid))) });
        }
        if (req.method === "POST" && url.pathname === "/api/login") {
          const input = await body(req);
          const username = String(input.username || "").trim().toLowerCase();
          const user = db.prepare("SELECT * FROM users WHERE username=? AND active=1").get(username);
          const attemptKey = `${req.socket.remoteAddress || "unknown"}:${username}`;
          const previous = loginAttempts.get(attemptKey);
          if (previous && previous.until > Date.now() && previous.count >= 8) {
            return json(res, 429, { error: "Too many sign-in attempts. Try again in 15 minutes." }, { "Retry-After": "900" });
          }
          const validPassword = typeof input.password === "string" && passwordMatches(input.password, user?.password_hash || dummyPasswordHash);
          if (!user || !validPassword) {
            const state = previous && previous.until > Date.now() ? previous : { count: 0, until: Date.now() + 15 * 60_000 };
            state.count++;
            loginAttempts.set(attemptKey, state);
            if (loginAttempts.size > 10_000) {
              for (const [key, value] of loginAttempts) if (value.until <= Date.now()) loginAttempts.delete(key);
              if (loginAttempts.size > 10_000) loginAttempts.delete(loginAttempts.keys().next().value);
            }
            return json(res, 401, { error: "Username or password is incorrect." });
          }
          loginAttempts.delete(attemptKey);
          setSession(res, user.id);
          audit(user.id, "login", "user", user.id);
          return json(res, 200, { user: safeUser(user) });
        }
        if (req.method === "POST" && url.pathname === "/api/logout") {
          const user = currentUser(req);
          const token = (req.headers.cookie || "").split(";").map((part) => part.trim())
            .find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
          if (token) db.prepare("DELETE FROM sessions WHERE token_hash=?").run(hashToken(decodeURIComponent(token)));
          res.setHeader("Set-Cookie", `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
          if (user) audit(user.id, "logout", "user", user.id);
          return json(res, 200, { ok: true });
        }

        const user = currentUser(req);
        if (!user) return json(res, 401, { error: "Please sign in to continue." });
        const path = url.pathname;
        if (req.method === "GET" && path === "/api/dashboard") {
          const stats = db.prepare(`SELECT
            COALESCE(SUM(CASE WHEN date(created_at,'+2 hours')=date('now','+2 hours') THEN total_cents ELSE 0 END),0) today_sales,
            COALESCE(SUM(CASE WHEN strftime('%Y-%m',created_at,'+2 hours')=strftime('%Y-%m','now','+2 hours') THEN total_cents ELSE 0 END),0) month_sales,
            COUNT(CASE WHEN date(created_at,'+2 hours')=date('now','+2 hours') THEN 1 END) today_count
            FROM sales WHERE status='completed'`).get();
          const cost = db.prepare(`SELECT COALESCE(SUM(si.quantity*si.unit_cost_cents),0) AS value           FROM sale_items si
          JOIN sales s ON s.id=si.sale_id WHERE date(s.created_at,'+2 hours')=date('now','+2 hours')`).get().value;
          const expenses = db.prepare(`SELECT COALESCE(SUM(amount_cents),0) AS value FROM expenses
            WHERE strftime('%Y-%m',created_at,'+2 hours')=strftime('%Y-%m','now','+2 hours')`).get().value;
          const stock = db.prepare(`SELECT COUNT(*) product_count, COALESCE(SUM(stock_qty),0) units,
            SUM(CASE WHEN stock_qty>0 AND stock_qty<=min_stock THEN 1 ELSE 0 END) low_stock,
            SUM(CASE WHEN stock_qty=0 THEN 1 ELSE 0 END) out_of_stock,
            COALESCE(SUM(stock_qty*cost_cents),0) stock_value FROM products WHERE status='active'`).get();
          const credit = db.prepare(`SELECT COALESCE(SUM(CASE entry_type WHEN 'purchase' THEN amount_cents ELSE -amount_cents END),0) value
            FROM credit_ledger`).get().value;
          const customers = db.prepare("SELECT COUNT(*) value FROM customers WHERE active=1").get().value;
          const recent = db.prepare(`SELECT s.reference,s.total_cents,s.created_at,u.display_name,c.name customer_name
            FROM sales s JOIN users u ON u.id=s.user_id LEFT JOIN customers c ON c.id=s.customer_id
            ORDER BY s.id DESC LIMIT 6`).all();
          const topProducts = db.prepare(`SELECT si.product_name name,SUM(si.quantity) quantity,SUM(si.quantity*si.unit_price_cents) sales_cents
            FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.created_at>=datetime('now','-30 days')
            GROUP BY si.product_name ORDER BY quantity DESC LIMIT 5`).all();
          const visibleStats = { ...stats, ...stock, outstanding_credit: credit, customers };
          if (user.role === "admin") {
            visibleStats.today_profit = stats.today_sales - cost;
            visibleStats.month_expenses = expenses;
          } else {
            delete visibleStats.stock_value;
            delete visibleStats.outstanding_credit;
          }
          const visibleProducts = user.role === "admin" ? topProducts : topProducts.map(({ sales_cents, ...product }) => product);
          return json(res, 200, { stats: visibleStats, recent, topProducts: visibleProducts });
        }
        if (req.method === "GET" && path === "/api/products") {
          const search = `%${(url.searchParams.get("search") || "").trim()}%`;
          let items = db.prepare(`SELECT * FROM products WHERE status='active' AND (name LIKE ? OR barcode LIKE ? OR sku LIKE ? OR category LIKE ?)
            ORDER BY name LIMIT 300`).all(search, search, search, search);
          if (user.role !== "admin") items = items.map(({ cost_cents, wholesale_cents, ...product }) => product);
          return json(res, 200, { products: items.map(productData) });
        }
        const productImageMatch = path.match(/^\/api\/products\/(\d+)\/image$/);
        if (req.method === "GET" && productImageMatch) {
          const row = db.prepare("SELECT image_data FROM products WHERE id=? AND status='active'").get(productImageMatch[1]);
          const match = row?.image_data?.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
          if (!match) return json(res, 404, { error: "Product image not found." });
          res.writeHead(200, { "Content-Type": match[1], "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" });
          return res.end(Buffer.from(match[2], "base64"));
        }
        if (req.method === "POST" && path === "/api/products") {
          adminOnly(user);
          const input = await body(req);
          const name = requireString(input.name, "Product name");
          const price = cents(input.sellingPrice, "Selling price", { min: 0.01 });
          const cost = cents(input.purchasePrice ?? 0, "Purchase price");
          const openingStock = integer(input.stockQuantity ?? 0, "Stock quantity");
          const imageData = productImage(input.imageData);
          const result = transaction(() => {
            const inserted = db.prepare(`INSERT INTO products (name,barcode,sku,category,brand,cost_cents,price_cents,wholesale_cents,stock_qty,min_stock,supplier,expires_on,image_data)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(name, input.barcode || null, input.sku || null,
              String(input.category || "Uncategorised").trim(), String(input.brand || "").trim(), cost, price,
              input.wholesalePrice == null ? null : cents(input.wholesalePrice, "Wholesale price"),
              openingStock, integer(input.minimumStock ?? 5, "Minimum stock"),
              String(input.supplier || "").trim(), optionalDate(input.expiryDate, "Expiry date"), imageData);
            if (openingStock > 0) {
              const ref = newRef("OPEN");
              db.prepare(`INSERT INTO inventory_movements (product_id,user_id,movement_type,quantity_delta,reference,note)
                VALUES (?,?,'opening',?,?,?)`).run(inserted.lastInsertRowid, user.id, openingStock, ref, "Opening stock");
            }
            audit(user.id, "create", "product", inserted.lastInsertRowid, name);
            return inserted;
          });
          return json(res, 201, { product: productData(db.prepare("SELECT * FROM products WHERE id=?").get(Number(result.lastInsertRowid))) });
        }
        const productMatch = path.match(/^\/api\/products\/(\d+)(?:\/(adjust|archive))?$/);
        if (req.method === "PATCH" && productMatch) {
          adminOnly(user);
          const product = requireProduct(productMatch[1]);
          const input = await body(req);
          const values = {
            name: input.name === undefined ? product.name : requireString(input.name, "Product name"),
            barcode: input.barcode === undefined ? product.barcode : (input.barcode || null),
            sku: input.sku === undefined ? product.sku : (input.sku || null),
            category: input.category === undefined ? product.category : String(input.category).trim(),
            brand: input.brand === undefined ? product.brand : String(input.brand).trim(),
            supplier: input.supplier === undefined ? product.supplier : String(input.supplier).trim(),
            cost: input.purchasePrice === undefined ? product.cost_cents : cents(input.purchasePrice, "Purchase price"),
            price: input.sellingPrice === undefined ? product.price_cents : cents(input.sellingPrice, "Selling price", { min: 0.01 }),
            minimum: input.minimumStock === undefined ? product.min_stock : integer(input.minimumStock, "Minimum stock"),
            expiry: input.expiryDate === undefined ? product.expires_on : optionalDate(input.expiryDate, "Expiry date"),
            imageData: input.imageData === undefined ? product.image_data : productImage(input.imageData),
          };
          db.prepare(`UPDATE products SET name=?,barcode=?,sku=?,category=?,brand=?,supplier=?,cost_cents=?,price_cents=?,min_stock=?,expires_on=?,image_data=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
            .run(values.name, values.barcode, values.sku, values.category, values.brand, values.supplier, values.cost, values.price, values.minimum, values.expiry, values.imageData, product.id);
          audit(user.id, "update", "product", product.id, values.name);
          return json(res, 200, { product: productData(requireProduct(product.id)) });
        }
        if (req.method === "POST" && productMatch?.[2] === "adjust") {
          adminOnly(user);
          const product = requireProduct(productMatch[1]);
          const input = await body(req);
          const delta = integer(input.quantityDelta, "Quantity adjustment", { min: -100_000_000, max: 100_000_000 });
          if (!delta) throw Object.assign(new Error("Quantity adjustment cannot be zero."), { status: 400 });
          const ref = newRef("ADJ");
          return transaction(() => {
            const change = db.prepare("UPDATE products SET stock_qty=stock_qty+?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND stock_qty+?>=0")
              .run(delta, product.id, delta);
            if (!change.changes) throw Object.assign(new Error("Adjustment would result in negative stock."), { status: 409 });
            db.prepare("INSERT INTO inventory_movements (product_id,user_id,movement_type,quantity_delta,reference,note) VALUES (?,?,?,?,?,?)")
              .run(product.id, user.id, "adjustment", delta, ref, String(input.note || "").slice(0, 250));
            audit(user.id, "adjust", "product", product.id, `${delta} ${ref}`);
            return json(res, 200, { product: requireProduct(product.id) });
          });
        }
        if (req.method === "POST" && productMatch?.[2] === "archive") {
          adminOnly(user);
          const product = requireProduct(productMatch[1]);
          db.prepare("UPDATE products SET status='archived' WHERE id=?").run(product.id);
          audit(user.id, "archive", "product", product.id, product.name);
          return json(res, 200, { ok: true });
        }
        if (req.method === "GET" && path === "/api/customers") {
          const search = `%${(url.searchParams.get("search") || "").trim()}%`;
          let customers = db.prepare(`SELECT c.*,COALESCE(SUM(CASE l.entry_type WHEN 'purchase' THEN l.amount_cents ELSE -l.amount_cents END),0) balance_cents
            FROM customers c LEFT JOIN credit_ledger l ON l.customer_id=c.id
            WHERE c.active=1 AND (c.name LIKE ? OR c.phone LIKE ? OR c.account_number LIKE ?)
            GROUP BY c.id ORDER BY c.name`).all(search, search, search);
          if (user.role !== "admin") customers = customers.map(({ balance_cents, credit_limit_cents, ...customer }) => customer);
          return json(res, 200, { customers });
        }
        if (req.method === "POST" && path === "/api/customers") {
          const input = await body(req);
          const name = requireString(input.name, "Customer name");
          const phone = requireString(input.phone, "Phone number", 40);
          const account = newRef("CUST");
          const result = db.prepare(`INSERT INTO customers (name,phone,email,address,account_number,credit_limit_cents)
            VALUES (?,?,?,?,?,?)`).run(name, phone, String(input.email || "").trim(), String(input.address || "").trim(),
            account, cents(input.creditLimit ?? 0, "Credit limit"));
          audit(user.id, "create", "customer", result.lastInsertRowid, name);
          return json(res, 201, { customer: db.prepare("SELECT * FROM customers WHERE id=?").get(Number(result.lastInsertRowid)) });
        }
        const customerPayMatch = path.match(/^\/api\/customers\/(\d+)\/payments$/);
        if (req.method === "POST" && customerPayMatch) {
          const input = await body(req);
          const customerId = Number(customerPayMatch[1]);
          const customer = db.prepare("SELECT * FROM customers WHERE id=? AND active=1").get(customerId);
          if (!customer) throw Object.assign(new Error("Customer not found."), { status: 404 });
          const amount = cents(input.amount, "Payment amount", { min: 0.01 });
          const method = String(input.method || "cash");
          if (!["cash", "card", "eft"].includes(method)) throw Object.assign(new Error("Choose cash, card or EFT."), { status: 400 });
          const requestKey = requireIdempotencyKey(req);
          return transaction(() => {
            const prior = db.prepare("SELECT * FROM credit_ledger WHERE request_key=?").get(requestKey);
            if (prior) {
              if (prior.customer_id !== customerId || prior.amount_cents !== amount || prior.payment_method !== method) {
                throw Object.assign(new Error("This payment key was already used for a different payment."), { status: 409 });
              }
              return json(res, 200, { reference: prior.reference, balance_cents: customerBalance(customerId), duplicate: true });
            }
            const balance = customerBalance(customerId);
            if (amount > balance) throw Object.assign(new Error("Payment cannot exceed the customer's outstanding balance."), { status: 409 });
            const reference = newRef("PAY");
            db.prepare(`INSERT INTO credit_ledger (customer_id,payment_reference,entry_type,amount_cents,payment_method,request_key,reference,user_id)
              VALUES (?,?,'payment',?,?,?,?,?)`).run(customerId, reference, amount, method, requestKey, reference, user.id);
            audit(user.id, "payment", "customer", customerId, reference);
            return json(res, 201, { reference, balance_cents: customerBalance(customerId) });
          });
        }
        if (req.method === "GET" && path === "/api/credit") {
          adminOnly(user);
          const rows = db.prepare(`SELECT c.id customer_id,c.name,c.phone,c.account_number,c.credit_limit_cents,
            COALESCE(SUM(CASE l.entry_type WHEN 'purchase' THEN l.amount_cents ELSE -l.amount_cents END),0) balance_cents,
            CASE WHEN COALESCE(SUM(CASE l.entry_type WHEN 'purchase' THEN l.amount_cents ELSE -l.amount_cents END),0)>0
              THEN MIN(CASE WHEN l.entry_type='purchase' AND l.due_date<date('now','+2 hours') THEN l.due_date END) END overdue_since
            FROM customers c LEFT JOIN credit_ledger l ON l.customer_id=c.id
            WHERE c.active=1 GROUP BY c.id ORDER BY balance_cents DESC,c.name`).all();
          return json(res, 200, { accounts: rows });
        }
        if (req.method === "GET" && path === "/api/sales") {
          adminOnly(user);
          const rows = db.prepare(`SELECT s.*,u.display_name,c.name customer_name,
            (SELECT group_concat(method || ':' || amount_cents, ', ') FROM sale_payments p WHERE p.sale_id=s.id) payment_summary
            FROM sales s JOIN users u ON u.id=s.user_id LEFT JOIN customers c ON c.id=s.customer_id ORDER BY s.id DESC LIMIT 100`).all();
          return json(res, 200, { sales: rows });
        }
        if (req.method === "POST" && path === "/api/sales") {
          const input = await body(req);
          const requestKey = requireIdempotencyKey(req);
          const requestFingerprint = fingerprint(input);
          const previousSale = replaySale(requestKey, requestFingerprint);
          if (previousSale) return json(res, 200, { sale: previousSale, duplicate: true });
          if (!Array.isArray(input.items) || !input.items.length || input.items.length > 100) {
            throw Object.assign(new Error("Add between 1 and 100 products to the sale."), { status: 400 });
          }
          if (!Array.isArray(input.payments) || !input.payments.length) {
            throw Object.assign(new Error("At least one payment method is required."), { status: 400 });
          }
          const discount = cents(input.discount ?? 0, "Discount");
          const items = input.items.map((line) => {
            const product = requireProduct(integer(line.productId, "Product"));
            const quantity = integer(line.quantity, "Quantity", { min: 1, max: 100_000 });
            return { product, quantity };
          });
          const subtotal = items.reduce((sum, line) => sum + line.product.price_cents * line.quantity, 0);
          if (discount >= subtotal) throw Object.assign(new Error("Discount must be less than the sale subtotal."), { status: 400 });
          if (discount > 0 && user.role !== "admin") {
            throw Object.assign(new Error("Only an administrator can apply a discount."), { status: 403 });
          }
          const total = subtotal - discount;
          const tenderedPayments = input.payments.map((p) => {
            if (!["cash", "card", "eft", "credit"].includes(p.method)) throw Object.assign(new Error("Unsupported payment method."), { status: 400 });
            return { method: p.method, amount: cents(p.amount, "Payment amount", { min: 0.01 }) };
          });
          const nonCashAmount = tenderedPayments.filter((p) => p.method !== "cash").reduce((sum, p) => sum + p.amount, 0);
          const cashTender = tenderedPayments.filter((p) => p.method === "cash").reduce((sum, p) => sum + p.amount, 0);
          if (nonCashAmount > total || cashTender + nonCashAmount < total) {
            throw Object.assign(new Error("Payment total is less than the sale total."), { status: 409 });
          }
          const payments = tenderedPayments.filter((p) => p.method !== "cash");
          const cashDue = Math.max(0, total - nonCashAmount);
          if (cashDue) payments.push({ method: "cash", amount: cashDue });
          const credit = payments.filter((p) => p.method === "credit").reduce((sum, p) => sum + p.amount, 0);
          const customerId = input.customerId == null ? null : integer(input.customerId, "Customer");
          const dueDate = optionalDate(input.dueDate, "Payment due date");
          if (credit && !customerId) throw Object.assign(new Error("Select a customer to use account credit."), { status: 400 });
          const ref = newRef("SALE");
          return transaction(() => {
            const duplicateSale = replaySale(requestKey, requestFingerprint);
            if (duplicateSale) return json(res, 200, { sale: duplicateSale, duplicate: true });
            for (const line of items) {
              const result = db.prepare("UPDATE products SET stock_qty=stock_qty-?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND stock_qty>=?")
                .run(line.quantity, line.product.id, line.quantity);
              if (!result.changes) throw Object.assign(new Error(`Not enough stock for ${line.product.name}.`), { status: 409 });
            }
            if (credit) {
              const customer = db.prepare("SELECT * FROM customers WHERE id=? AND active=1").get(customerId);
              if (!customer) throw Object.assign(new Error("Customer not found."), { status: 404 });
              if (customerBalance(customerId) + credit > customer.credit_limit_cents) {
                throw Object.assign(new Error("This sale would exceed the customer's credit limit."), { status: 409 });
              }
            }
            const changeCents = cashTender - cashDue;
            const saleId = Number(db.prepare(`INSERT INTO sales (reference,user_id,customer_id,total_cents,discount_cents,change_cents,idempotency_key,request_fingerprint)
              VALUES (?,?,?,?,?,?,?,?)`).run(ref, user.id, customerId, total, discount, changeCents, requestKey, requestFingerprint).lastInsertRowid);
            const addItem = db.prepare(`INSERT INTO sale_items (sale_id,product_id,product_name,quantity,unit_price_cents,unit_cost_cents)
              VALUES (?,?,?,?,?,?)`);
            const movement = db.prepare(`INSERT INTO inventory_movements (product_id,user_id,movement_type,quantity_delta,reference)
              VALUES (?,?,'sale',?,?)`);
            for (const line of items) {
              addItem.run(saleId, line.product.id, line.product.name, line.quantity, line.product.price_cents, line.product.cost_cents);
              movement.run(line.product.id, user.id, -line.quantity, ref);
            }
            const addPayment = db.prepare("INSERT INTO sale_payments (sale_id,method,amount_cents,reference) VALUES (?,?,?,?)");
            for (const payment of payments) {
              const paymentRef = newRef("PMT");
              addPayment.run(saleId, payment.method, payment.amount, paymentRef);
              if (payment.method === "credit") db.prepare(`INSERT INTO credit_ledger (customer_id,sale_id,entry_type,amount_cents,due_date,reference,user_id)
                VALUES (?,?,'purchase',?,?,?,?)`).run(customerId, saleId, payment.amount, dueDate, paymentRef, user.id);
            }
            audit(user.id, "complete", "sale", saleId, ref);
            return json(res, 201, { sale: { id: saleId, reference: ref, total_cents: total, subtotal_cents: subtotal, change_cents: changeCents, items: items.map(({ product, quantity }) => ({ name: product.name, quantity, unit_price_cents: product.price_cents })) } });
          });
        }
        if (req.method === "POST" && path === "/api/receivings") {
          adminOnly(user);
          const input = await body(req);
          if (!Array.isArray(input.items) || !input.items.length) throw Object.assign(new Error("Add at least one product to the stock receipt."), { status: 400 });
          const supplierName = String(input.supplierName || "").trim();
          const invoiceNumber = String(input.invoiceNumber || "").trim();
          const ref = newRef("RCV");
          return transaction(() => {
            const supplier = supplierName ? db.prepare("SELECT id FROM suppliers WHERE name=? COLLATE NOCASE").get(supplierName) : null;
            const receivingId = Number(db.prepare("INSERT INTO stock_receivings (reference,supplier_id,supplier_name,invoice_number,user_id) VALUES (?,?,?,?,?)")
              .run(ref, supplier?.id ?? null, supplierName, invoiceNumber, user.id).lastInsertRowid);
            for (const line of input.items) {
              const product = requireProduct(integer(line.productId, "Product"));
              const quantity = integer(line.quantity, "Quantity", { min: 1 });
              const cost = cents(line.purchasePrice, "Purchase price");
              const price = line.sellingPrice == null ? product.price_cents : cents(line.sellingPrice, "Selling price");
              db.prepare("UPDATE products SET stock_qty=stock_qty+?,cost_cents=?,price_cents=?,supplier=CASE WHEN ?='' THEN supplier ELSE ? END,updated_at=CURRENT_TIMESTAMP WHERE id=?")
                .run(quantity, cost, price, supplierName, supplierName, product.id);
              db.prepare("INSERT INTO receiving_items (receiving_id,product_id,quantity,unit_cost_cents,unit_price_cents) VALUES (?,?,?,?,?)")
                .run(receivingId, product.id, quantity, cost, price);
              db.prepare(`INSERT INTO inventory_movements (product_id,user_id,movement_type,quantity_delta,reference,note)
                VALUES (?,?,'receiving',?,?,?)`).run(product.id, user.id, quantity, ref, invoiceNumber);
            }
            audit(user.id, "receive", "stock_receiving", receivingId, ref);
            return json(res, 201, { reference: ref });
          });
        }
        if (req.method === "GET" && path === "/api/receivings") {
          adminOnly(user);
          return json(res, 200, { receivings: db.prepare(`SELECT r.*,u.display_name,
            COALESCE(SUM(i.quantity*i.unit_cost_cents),0) total_cents,COUNT(i.id) line_count
            FROM stock_receivings r JOIN users u ON u.id=r.user_id LEFT JOIN receiving_items i ON i.receiving_id=r.id
            GROUP BY r.id ORDER BY r.id DESC LIMIT 100`).all() });
        }
        if (req.method === "GET" && path === "/api/expenses") {
          adminOnly(user);
          return json(res, 200, { expenses: db.prepare("SELECT e.*,u.display_name FROM expenses e JOIN users u ON u.id=e.user_id ORDER BY e.id DESC LIMIT 100").all() });
        }
        if (req.method === "POST" && path === "/api/expenses") {
          adminOnly(user);
          const input = await body(req);
          const description = requireString(input.description, "Description");
          const category = requireString(input.category, "Category", 80);
          const amount = cents(input.amount, "Expense amount", { min: 0.01 });
          if (!["cash", "card", "eft"].includes(input.paymentMethod)) throw Object.assign(new Error("Choose cash, card or EFT."), { status: 400 });
          const ref = newRef("EXP");
          db.prepare("INSERT INTO expenses (reference,description,category,amount_cents,payment_method,user_id) VALUES (?,?,?,?,?,?)")
            .run(ref, description, category, amount, input.paymentMethod, user.id);
          audit(user.id, "create", "expense", ref, description);
          return json(res, 201, { reference: ref });
        }
        if (req.method === "GET" && path === "/api/suppliers") {
          adminOnly(user);
          return json(res, 200, { suppliers: db.prepare("SELECT * FROM suppliers ORDER BY name").all() });
        }
        if (req.method === "POST" && path === "/api/suppliers") {
          adminOnly(user);
          const input = await body(req);
          const name = requireString(input.name, "Supplier name");
          const result = db.prepare("INSERT INTO suppliers (name,contact_person,phone,email,address) VALUES (?,?,?,?,?)")
            .run(name, String(input.contactPerson || "").trim(), String(input.phone || "").trim(), String(input.email || "").trim(), String(input.address || "").trim());
          audit(user.id, "create", "supplier", result.lastInsertRowid, name);
          return json(res, 201, { id: Number(result.lastInsertRowid) });
        }
        if (req.method === "GET" && path === "/api/reports/sales") {
          adminOnly(user);
          const from = url.searchParams.get("from") || new Date().toISOString().slice(0, 10);
          const to = url.searchParams.get("to") || from;
          const rows = db.prepare(`SELECT date(s.created_at,'+2 hours') date,COUNT(*) transactions,SUM(s.total_cents) revenue,
            SUM((SELECT SUM(si.quantity*si.unit_cost_cents) FROM sale_items si WHERE si.sale_id=s.id)) cost
            FROM sales s WHERE date(s.created_at,'+2 hours') BETWEEN ? AND ? GROUP BY date(s.created_at,'+2 hours') ORDER BY date`).all(from, to);
          return json(res, 200, { rows: rows.map((row) => ({ ...row, gross_profit: row.revenue - row.cost })) });
        }
        return json(res, 404, { error: "API endpoint not found." });
      }

      if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "Method not allowed." });
      if (url.pathname === "/favicon.ico") {
        res.writeHead(204);
        return res.end();
      }
      const requested = url.pathname === "/" || url.pathname === "/price-check"
        ? "/index.html"
        : decodeURIComponent(url.pathname);
      const filePath = normalize(join(publicDir, requested));
      if (!filePath.startsWith(`${publicDir}/`)) return json(res, 404, { error: "Not found." });
      const data = await readFile(filePath).catch(() => null);
      if (!data) return json(res, 404, { error: "Not found." });
      const contentTypes = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml" };
      res.writeHead(200, { "Content-Type": contentTypes[extname(filePath)] || "application/octet-stream", "Cache-Control": "no-cache" });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch (error) {
      if (error.code === "ERR_SQLITE_ERROR" && /UNIQUE constraint failed/.test(error.message)) {
        return json(res, 409, { error: "A record with that barcode, SKU, or account number already exists." });
      }
      if (error.code === "ERR_SQLITE_ERROR" && /CHECK constraint failed/.test(error.message)) {
        return json(res, 400, { error: "One or more values are outside the allowed range." });
      }
      if (!error.status) console.error(error);
      return json(res, error.status || 500, { error: error.status ? error.message : "An unexpected server error occurred." });
    }
  });
  server.database = db;
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createAppServer();
  const port = Number(process.env.PORT || 3000);
  server.listen(port, "0.0.0.0", () => console.log(`BAFANA TUCKSHOP POS listening on http://localhost:${port}`));
  const shutdown = () => server.close(() => { server.database.close(); process.exit(0); });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
