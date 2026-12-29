import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { neon } from "@neondatabase/serverless";

const COOKIE_NAME = "bafana_session";
const SESSION_DAYS = 7;
const publicPriceChecks = new Map();
const hash = (value) => createHash("sha256").update(value).digest("hex");
const newPasswordHash = (password, salt = randomBytes(16).toString("hex")) =>
  `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
const matchesPassword = (password, stored) => {
  const [salt, expected] = stored.split(":");
  const actual = scryptSync(password, salt, 64);
  const expectedBuffer = Buffer.from(expected, "hex");
  return expectedBuffer.length === actual.length && timingSafeEqual(actual, expectedBuffer);
};
const dummyPasswordHash = newPasswordHash(randomBytes(32).toString("hex"));
const reference = (prefix) =>
  `${prefix}-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(3).toString("hex").toUpperCase()}`;
const safeUser = (row) => row && ({
  id: Number(row.id), username: row.username, displayName: row.display_name, role: row.role,
});
const productData = (row) => {
  if (!row) return row;
  const { image_data: imageData, ...product } = row;
  return {
    ...product, id: Number(row.id), cost_cents: Number(row.cost_cents), price_cents: Number(row.price_cents),
    wholesale_cents: row.wholesale_cents == null ? null : Number(row.wholesale_cents),
    stock_qty: Number(row.stock_qty), min_stock: Number(row.min_stock),
    image_url: imageData ? `/api/products/${row.id}/image?v=${createHash("sha256").update(imageData).digest("hex").slice(0, 12)}` : null,
  };
};
const customerData = (row) => row && ({
  ...row, id: Number(row.id), credit_limit_cents: Number(row.credit_limit_cents),
  ...(row.balance_cents === undefined ? {} : { balance_cents: Number(row.balance_cents) }),
});
const canonical = (value) => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
    : value;

function send(res, status, value, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(value));
}

async function getBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 1_000_000) throw Object.assign(new Error("Request body is too large."), { status: 413 });
  }
  try { return text ? JSON.parse(text) : {}; }
  catch { throw Object.assign(new Error("Request body must be valid JSON."), { status: 400 }); }
}

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}
function productImage(value) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.length > 700_000) {
    fail("Product image must be 512 KB or smaller.");
  }
  const match = value.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match || Buffer.from(match[2], "base64").length > 512 * 1024) {
    fail("Choose a JPEG, PNG or WebP image up to 512 KB.");
  }
  return value;
}
function requiredString(value, label, max = 160) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    fail(`${label} is required and must be shorter than ${max + 1} characters.`);
  }
  return value.trim();
}
function whole(value, label, min = 0, max = 100_000_000) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(`${label} must be a whole number between ${min} and ${max}.`);
  return value;
}
function asCents(value, label, min = 0) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > 1_000_000_000) fail(`${label} must be a valid amount.`);
  return Math.round(value * 100);
}
function validDate(value, label) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(`${label} must use YYYY-MM-DD format.`);
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) fail(`${label} must be a valid date.`);
  return value;
}
function requireAdmin(user) {
  if (user.role !== "admin") fail("Administrator access is required.", 403);
}
function idempotencyKey(req) {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || key.length < 16 || key.length > 100) fail("A unique Idempotency-Key is required.", 400);
  return key;
}
function parseCookie(req) {
  const token = (req.headers.cookie || "").split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`))?.slice(COOKIE_NAME.length + 1);
  try { return token ? decodeURIComponent(token) : null; } catch { return null; }
}
function setCookie(res, token) {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}${process.env.NODE_ENV === "production" ? "; Secure" : ""}`);
}
function ensureSameOrigin(req) {
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) fail("Cross-origin requests are not allowed.", 403);
}

function database() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) fail("Database is not configured. Set DATABASE_URL in Vercel project settings.", 503);
  return neon(connectionString);
}

export default async function handler(req, res) {
  try {
    const url = new URL(req.url, `https://${req.headers.host || "localhost"}`);
    const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
    const method = req.method || "GET";
    if (["POST", "PATCH", "DELETE"].includes(method)) ensureSameOrigin(req);
    const sql = database();

    if (method === "GET" && path === "session") {
      const token = parseCookie(req);
      const [user] = token ? await sql.query(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.token_hash=$1 AND s.expires_at>now() AND u.active`, [hash(token)]) : [];
      const [setup] = await sql`SELECT EXISTS (SELECT 1 FROM users) AS configured`;
      return send(res, 200, { authenticated: Boolean(user), user: safeUser(user), setupRequired: !setup.configured });
    }

    if (method === "GET" && path === "public/price-check") {
      const barcode = (url.searchParams.get("barcode") || "").trim();
      if (!barcode || barcode.length > 128) fail("Enter or scan a barcode.");
      const now = Date.now();
      const forwardedFor = String(req.headers["x-forwarded-for"] || "unknown");
      const clientKey = hash(forwardedFor.split(",")[0].trim());
      const attempts = publicPriceChecks.get(clientKey);
      if (attempts && attempts.until > now && attempts.count >= 60) {
        return send(res, 429, { error: "Too many price checks. Please wait a minute and try again." }, { "Retry-After": "60" });
      }
      publicPriceChecks.set(clientKey, attempts && attempts.until > now
        ? { count: attempts.count + 1, until: attempts.until }
        : { count: 1, until: now + 60_000 });
      if (publicPriceChecks.size > 10_000) {
        for (const [key, value] of publicPriceChecks) if (value.until <= now) publicPriceChecks.delete(key);
        if (publicPriceChecks.size > 10_000) publicPriceChecks.delete(publicPriceChecks.keys().next().value);
      }
      const [product] = await sql.query("SELECT name,price_cents FROM products WHERE barcode=$1 AND status='active'", [barcode]);
      if (!product) fail("No active product matches that barcode.", 404);
      return send(res, 200, { product: { name: product.name, price_cents: Number(product.price_cents) } });
    }

    if (method === "POST" && path === "setup") {
      const input = await getBody(req);
      const username = requiredString(input.username, "Username", 40).toLowerCase();
      const name = requiredString(input.displayName, "Name", 100);
      if (typeof input.password !== "string" || input.password.length < 12 || input.password.length > 256) {
        fail("Password must be at least 12 characters.");
      }
      const [user] = await sql.query("SELECT (create_initial_admin($1, $2, $3)).*", [username, name, newPasswordHash(input.password)]);
      const token = randomBytes(32).toString("base64url");
      await sql.query("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '7 days')", [hash(token), user.id]);
      await sql.query("INSERT INTO audit_log (user_id,action,entity_type,entity_id) VALUES ($1,'create','user',$1)", [user.id]);
      setCookie(res, token);
      return send(res, 201, { user: safeUser(user) });
    }

    if (method === "POST" && path === "login") {
      const input = await getBody(req);
      const username = String(input.username || "").trim().toLowerCase();
      const forwardedFor = String(req.headers["x-forwarded-for"] || "unknown");
      const clientIp = forwardedFor.split(",").at(-1).trim();
      const attemptKey = hash(`${clientIp}:${username}`);
      const [attempt] = await sql.query("SELECT attempt_count,window_until>now() AS locked FROM login_attempts WHERE attempt_key=$1", [attemptKey]);
      if (attempt?.locked && attempt.attempt_count >= 8) {
        return send(res, 429, { error: "Too many sign-in attempts. Try again in 15 minutes." }, { "Retry-After": "900" });
      }
      const [user] = await sql.query("SELECT * FROM users WHERE username=$1 AND active", [username]);
      const matched = typeof input.password === "string" && matchesPassword(input.password, user?.password_hash || dummyPasswordHash);
      if (!user || !matched) {
        await sql.query(`INSERT INTO login_attempts (attempt_key,attempt_count,window_until) VALUES ($1,1,now()+interval '15 minutes')
          ON CONFLICT (attempt_key) DO UPDATE SET
            attempt_count=CASE WHEN login_attempts.window_until<=now() THEN 1 ELSE login_attempts.attempt_count+1 END,
            window_until=CASE WHEN login_attempts.window_until<=now() THEN now()+interval '15 minutes' ELSE login_attempts.window_until END`,
        [attemptKey]);
        if (Math.random() < 0.02) await sql`DELETE FROM login_attempts WHERE window_until < now()`;
        return send(res, 401, { error: "Username or password is incorrect." });
      }
      await sql.query("DELETE FROM login_attempts WHERE attempt_key=$1", [attemptKey]);
      const token = randomBytes(32).toString("base64url");
      await sql.query("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '7 days')", [hash(token), user.id]);
      await sql.query("INSERT INTO audit_log (user_id,action,entity_type,entity_id) VALUES ($1,'login','user',$1)", [user.id]);
      setCookie(res, token);
      return send(res, 200, { user: safeUser(user) });
    }

    if (method === "POST" && path === "logout") {
      const token = parseCookie(req);
      if (token) await sql.query("DELETE FROM sessions WHERE token_hash=$1", [hash(token)]);
      setCookie(res, "");
      return send(res, 200, { ok: true });
    }

    const token = parseCookie(req);
    if (!token) return send(res, 401, { error: "Please sign in to continue." });
    const [user] = await sql.query(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=$1 AND s.expires_at>now() AND u.active`, [hash(token)]);
    if (!user) return send(res, 401, { error: "Please sign in to continue." });

    if (method === "GET" && path === "dashboard") {
      const [stats] = await sql`SELECT
        coalesce(sum(total_cents) FILTER (WHERE (created_at AT TIME ZONE 'Africa/Johannesburg')::date=(now() AT TIME ZONE 'Africa/Johannesburg')::date),0)::bigint AS today_sales,
        coalesce(sum(total_cents) FILTER (WHERE date_trunc('month',created_at AT TIME ZONE 'Africa/Johannesburg')=date_trunc('month',now() AT TIME ZONE 'Africa/Johannesburg')),0)::bigint AS month_sales,
        count(*) FILTER (WHERE (created_at AT TIME ZONE 'Africa/Johannesburg')::date=(now() AT TIME ZONE 'Africa/Johannesburg')::date)::int AS today_count
        FROM sales WHERE status='completed'`;
      const [[cost], [expenses], [stock], [credit], [customers], recent, topProducts] = await Promise.all([
        sql`SELECT coalesce(sum(i.quantity*i.unit_cost_cents),0)::bigint value FROM sale_items i JOIN sales s ON s.id=i.sale_id WHERE (s.created_at AT TIME ZONE 'Africa/Johannesburg')::date=(now() AT TIME ZONE 'Africa/Johannesburg')::date`,
        sql`SELECT coalesce(sum(amount_cents),0)::bigint value FROM expenses WHERE date_trunc('month',created_at AT TIME ZONE 'Africa/Johannesburg')=date_trunc('month',now() AT TIME ZONE 'Africa/Johannesburg')`,
        sql`SELECT count(*)::int product_count,coalesce(sum(stock_qty),0)::bigint units,
          count(*) FILTER (WHERE stock_qty>0 AND stock_qty<=min_stock)::int low_stock,
          count(*) FILTER (WHERE stock_qty=0)::int out_of_stock,coalesce(sum(stock_qty*cost_cents),0)::bigint stock_value
          FROM products WHERE status='active'`,
        sql`SELECT coalesce(sum(CASE entry_type WHEN 'purchase' THEN amount_cents ELSE -amount_cents END),0)::bigint value FROM credit_ledger`,
        sql`SELECT count(*)::int value FROM customers WHERE active`,
        sql`SELECT s.reference,s.total_cents,s.created_at,u.display_name,c.name customer_name FROM sales s JOIN users u ON u.id=s.user_id LEFT JOIN customers c ON c.id=s.customer_id ORDER BY s.id DESC LIMIT 6`,
        sql`SELECT i.product_name name,sum(i.quantity)::bigint quantity,sum(i.quantity*i.unit_price_cents)::bigint sales_cents
          FROM sale_items i JOIN sales s ON s.id=i.sale_id WHERE s.created_at>=now()-interval '30 days'
          GROUP BY i.product_name ORDER BY quantity DESC LIMIT 5`,
      ]);
      const output = { ...stats, ...stock, outstanding_credit: credit.value, customers: customers.value };
      if (user.role === "admin") {
        output.today_profit = Number(stats.today_sales) - Number(cost.value);
        output.month_expenses = expenses.value;
      } else {
        delete output.stock_value;
        delete output.outstanding_credit;
      }
      return send(res, 200, { stats: output, recent, topProducts: user.role === "admin" ? topProducts : topProducts.map(({ sales_cents, ...item }) => item) });
    }

    if (method === "GET" && path === "products") {
      const term = `%${(url.searchParams.get("search") || "").trim()}%`;
      let products = await sql.query(`SELECT * FROM products WHERE status='active'
        AND (name ILIKE $1 OR coalesce(barcode,'') ILIKE $1 OR coalesce(sku,'') ILIKE $1 OR category ILIKE $1)
        ORDER BY name LIMIT 300`, [term]);
      if (user.role !== "admin") products = products.map(({ cost_cents, wholesale_cents, ...product }) => product);
      return send(res, 200, { products: products.map(productData) });
    }
    const productImageRoute = path.match(/^products\/(\d+)\/image$/);
    if (method === "GET" && productImageRoute) {
      const [product] = await sql.query("SELECT image_data FROM products WHERE id=$1 AND status='active'", [productImageRoute[1]]);
      const match = product?.image_data?.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
      if (!match) fail("Product image not found.", 404);
      res.writeHead(200, {
        "Content-Type": match[1], "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff",
      });
      return res.end(Buffer.from(match[2], "base64"));
    }
    if (method === "POST" && path === "products") {
      requireAdmin(user);
      const input = await getBody(req);
      requiredString(input.name, "Product name");
      asCents(input.sellingPrice, "Selling price", 0.01);
      asCents(input.purchasePrice ?? 0, "Purchase price");
      whole(input.stockQuantity ?? 0, "Stock quantity");
      whole(input.minimumStock ?? 5, "Minimum stock");
      productImage(input.imageData);
      const [product] = await sql.query("SELECT (create_product($1::jsonb,$2)).*", [JSON.stringify(input), user.id]);
      return send(res, 201, { product: productData(product) });
    }

    const productRoute = path.match(/^products\/(\d+)(?:\/(adjust|archive))?$/);
    if (method === "PATCH" && productRoute?.[1] && !productRoute[2]) {
      requireAdmin(user);
      const input = await getBody(req);
      const [prior] = await sql.query("SELECT * FROM products WHERE id=$1 AND status='active'", [productRoute[1]]);
      if (!prior) fail("Product not found.", 404);
      const name = input.name === undefined ? prior.name : requiredString(input.name, "Product name");
      const barcode = input.barcode === undefined ? prior.barcode : input.barcode || null;
      const sku = input.sku === undefined ? prior.sku : input.sku || null;
      const category = input.category === undefined ? prior.category : String(input.category).trim();
      const brand = input.brand === undefined ? prior.brand : String(input.brand).trim();
      const supplier = input.supplier === undefined ? prior.supplier : String(input.supplier).trim();
      const cost = input.purchasePrice === undefined ? prior.cost_cents : asCents(input.purchasePrice, "Purchase price");
      const price = input.sellingPrice === undefined ? prior.price_cents : asCents(input.sellingPrice, "Selling price", 0.01);
      const minStock = input.minimumStock === undefined ? prior.min_stock : whole(input.minimumStock, "Minimum stock");
      const expiry = input.expiryDate === undefined ? prior.expires_on : validDate(input.expiryDate, "Expiry date");
      const imageData = input.imageData === undefined ? prior.image_data : productImage(input.imageData);
      const [product] = await sql.query(`UPDATE products SET name=$1,barcode=$2,sku=$3,category=$4,brand=$5,supplier=$6,
        cost_cents=$7,price_cents=$8,min_stock=$9,expires_on=$10,image_data=$11,updated_at=now() WHERE id=$12 RETURNING *`,
      [name, barcode, sku, category, brand, supplier, cost, price, minStock, expiry, imageData, productRoute[1]]);
      await sql.query("INSERT INTO audit_log (user_id,action,entity_type,entity_id,details) VALUES ($1,'update','product',$2,$3)", [user.id, product.id, name]);
      return send(res, 200, { product: productData(product) });
    }
    if (method === "POST" && productRoute?.[2] === "adjust") {
      requireAdmin(user);
      const input = await getBody(req);
      const delta = whole(input.quantityDelta, "Quantity adjustment", -100_000_000, 100_000_000);
      if (!delta) fail("Quantity adjustment cannot be zero.");
      const [product] = await sql.query("SELECT (adjust_product_stock($1,$2,$3,$4)).*", [productRoute[1], user.id, delta, String(input.note || "")]);
      return send(res, 200, { product: productData(product) });
    }
    if (method === "POST" && productRoute?.[2] === "archive") {
      requireAdmin(user);
      const [product] = await sql.query("UPDATE products SET status='archived' WHERE id=$1 AND status='active' RETURNING id,name", [productRoute[1]]);
      if (!product) fail("Product not found.", 404);
      await sql.query("INSERT INTO audit_log (user_id,action,entity_type,entity_id,details) VALUES ($1,'archive','product',$2,$3)", [user.id, product.id, product.name]);
      return send(res, 200, { ok: true });
    }

    if (method === "GET" && path === "customers") {
      const term = `%${(url.searchParams.get("search") || "").trim()}%`;
      let rows = await sql.query(`SELECT c.*,coalesce(sum(CASE l.entry_type WHEN 'purchase' THEN l.amount_cents ELSE -l.amount_cents END),0)::bigint balance_cents
        FROM customers c LEFT JOIN credit_ledger l ON l.customer_id=c.id WHERE c.active
        AND (c.name ILIKE $1 OR c.phone ILIKE $1 OR c.account_number ILIKE $1)
        GROUP BY c.id ORDER BY c.name`, [term]);
      if (user.role !== "admin") rows = rows.map(({ balance_cents, credit_limit_cents, ...row }) => row);
      return send(res, 200, { customers: rows.map(customerData) });
    }
    if (method === "POST" && path === "customers") {
      const input = await getBody(req);
      requiredString(input.name, "Customer name");
      requiredString(input.phone, "Phone number", 40);
      asCents(input.creditLimit ?? 0, "Credit limit");
      if (user.role !== "admin" && Number(input.creditLimit || 0) > 0) fail("Administrator access is required to set a customer credit limit.", 403);
      const [customer] = await sql.query("SELECT (create_customer($1::jsonb,$2)).*", [JSON.stringify(input), user.id]);
      return send(res, 201, { customer: customerData(customer) });
    }

    const paymentRoute = path.match(/^customers\/(\d+)\/payments$/);
    if (method === "POST" && paymentRoute) {
      const input = await getBody(req);
      const amount = asCents(input.amount, "Payment amount", 0.01);
      const paymentMethod = String(input.method || "cash");
      if (!["cash", "card", "eft"].includes(paymentMethod)) fail("Choose cash, card or EFT.");
      const key = idempotencyKey(req);
      const [payment] = await sql.query("SELECT record_credit_payment($1,$2,$3,$4,$5) AS result",
        [paymentRoute[1], user.id, amount, paymentMethod, key]);
      return send(res, payment.result.duplicate ? 200 : 201, payment.result);
    }

    if (method === "GET" && path === "credit") {
      requireAdmin(user);
      const accounts = await sql`SELECT c.id customer_id,c.name,c.phone,c.account_number,c.credit_limit_cents,
        coalesce(sum(CASE l.entry_type WHEN 'purchase' THEN l.amount_cents ELSE -l.amount_cents END),0)::bigint balance_cents,
        CASE WHEN coalesce(sum(CASE l.entry_type WHEN 'purchase' THEN l.amount_cents ELSE -l.amount_cents END),0)>0
          THEN min(l.due_date) FILTER (WHERE l.entry_type='purchase' AND l.due_date<(now() AT TIME ZONE 'Africa/Johannesburg')::date) END overdue_since
        FROM customers c LEFT JOIN credit_ledger l ON l.customer_id=c.id WHERE c.active GROUP BY c.id
        ORDER BY balance_cents DESC,c.name`;
      return send(res, 200, { accounts: accounts.map((account) => ({
        ...account, customer_id: Number(account.customer_id), credit_limit_cents: Number(account.credit_limit_cents),
        balance_cents: Number(account.balance_cents),
      })) });
    }

    if (method === "GET" && path === "sales") {
      requireAdmin(user);
      const sales = await sql`SELECT s.*,u.display_name,c.name customer_name,
        (SELECT string_agg(method || ':' || amount_cents, ', ') FROM sale_payments p WHERE p.sale_id=s.id) payment_summary
        FROM sales s JOIN users u ON u.id=s.user_id LEFT JOIN customers c ON c.id=s.customer_id ORDER BY s.id DESC LIMIT 100`;
      return send(res, 200, { sales });
    }
    if (method === "POST" && path === "sales") {
      const input = await getBody(req);
      if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 100) fail("Add between 1 and 100 products to the sale.");
      if (!Array.isArray(input.payments) || input.payments.length < 1) fail("At least one payment method is required.");
      const key = idempotencyKey(req);
      const digest = hash(JSON.stringify(canonical(input)));
      const [result] = await sql.query("SELECT complete_sale($1::jsonb,$2,$3,$4) AS sale", [JSON.stringify(input), user.id, key, digest]);
      const { duplicate, ...sale } = result.sale;
      return send(res, duplicate ? 200 : 201, { sale, ...(duplicate ? { duplicate: true } : {}) });
    }

    if (method === "GET" && path === "receivings") {
      requireAdmin(user);
      const receivings = await sql`SELECT r.*,u.display_name,coalesce(sum(i.quantity*i.unit_cost_cents),0)::bigint total_cents,count(i.id)::int line_count
        FROM stock_receivings r JOIN users u ON u.id=r.user_id LEFT JOIN receiving_items i ON i.receiving_id=r.id
        GROUP BY r.id,u.display_name ORDER BY r.id DESC LIMIT 100`;
      return send(res, 200, { receivings });
    }
    if (method === "POST" && path === "receivings") {
      requireAdmin(user);
      const input = await getBody(req);
      if (!Array.isArray(input.items) || input.items.length < 1) fail("Add at least one product to the stock receipt.");
      const [receipt] = await sql.query("SELECT receive_stock($1::jsonb,$2) AS result", [JSON.stringify(input), user.id]);
      return send(res, 201, receipt.result);
    }

    if (method === "GET" && path === "expenses") {
      requireAdmin(user);
      const expenses = await sql`SELECT e.*,u.display_name FROM expenses e JOIN users u ON u.id=e.user_id ORDER BY e.id DESC LIMIT 100`;
      return send(res, 200, { expenses });
    }
    if (method === "POST" && path === "expenses") {
      requireAdmin(user);
      const input = await getBody(req);
      const description = requiredString(input.description, "Description");
      const category = requiredString(input.category, "Category", 80);
      const amount = asCents(input.amount, "Expense amount", 0.01);
      if (!["cash", "card", "eft"].includes(input.paymentMethod)) fail("Choose cash, card or EFT.");
      const ref = reference("EXP");
      const [expense] = await sql.query(`INSERT INTO expenses (reference,description,category,amount_cents,payment_method,user_id)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [ref, description, category, amount, input.paymentMethod, user.id]);
      await sql.query("INSERT INTO audit_log (user_id,action,entity_type,entity_id,details) VALUES ($1,'create','expense',$2,$3)", [user.id, ref, description]);
      return send(res, 201, { reference: ref, id: expense.id });
    }

    if (method === "GET" && path === "suppliers") {
      requireAdmin(user);
      return send(res, 200, { suppliers: await sql`SELECT * FROM suppliers ORDER BY name` });
    }
    if (method === "POST" && path === "suppliers") {
      requireAdmin(user);
      const input = await getBody(req);
      const name = requiredString(input.name, "Supplier name");
      const [supplier] = await sql.query(`INSERT INTO suppliers (name,contact_person,phone,email,address) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [name, String(input.contactPerson || "").trim(), String(input.phone || "").trim(), String(input.email || "").trim(), String(input.address || "").trim()]);
      await sql.query("INSERT INTO audit_log (user_id,action,entity_type,entity_id,details) VALUES ($1,'create','supplier',$2,$3)", [user.id, supplier.id, name]);
      return send(res, 201, { id: Number(supplier.id) });
    }

    if (method === "GET" && path === "reports/sales") {
      requireAdmin(user);
      const from = validDate(url.searchParams.get("from") || new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Johannesburg" }), "From date");
      const to = validDate(url.searchParams.get("to") || from, "To date");
      if (from > to) fail("Choose a valid date range.");
      const rows = await sql.query(`SELECT (s.created_at AT TIME ZONE 'Africa/Johannesburg')::date AS date,count(*)::int transactions,
        sum(s.total_cents)::bigint revenue,
        sum((SELECT sum(i.quantity*i.unit_cost_cents) FROM sale_items i WHERE i.sale_id=s.id))::bigint cost
        FROM sales s WHERE (s.created_at AT TIME ZONE 'Africa/Johannesburg')::date BETWEEN $1::date AND $2::date
        GROUP BY 1 ORDER BY 1`, [from, to]);
      return send(res, 200, { rows: rows.map((row) => ({ ...row, gross_profit: Number(row.revenue) - Number(row.cost) })) });
    }

    return send(res, 404, { error: "API endpoint not found." });
  } catch (error) {
    const code = error.code;
    if (error.status) return send(res, error.status, { error: error.message });
    if (code === "23505") return send(res, 409, { error: "A record with that barcode, SKU, account number or reference already exists." });
    if (code === "42501") return send(res, 403, { error: error.message });
    if (["22023", "22P02", "22007", "22008"].includes(code)) return send(res, 400, { error: error.message });
    if (["P0001", "P0002"].includes(code)) return send(res, code === "P0002" ? 404 : 409, { error: error.message });
    if (code === "42P01") return send(res, 503, { error: "The PostgreSQL schema is not installed. Run db/schema.sql in the Neon SQL Editor." });
    console.error("Vercel API error:", error);
    return send(res, process.env.DATABASE_URL ? 500 : 503, {
      error: process.env.DATABASE_URL ? "An unexpected server error occurred." : "Database is not configured. Set DATABASE_URL in Vercel project settings.",
    });
  }
}
