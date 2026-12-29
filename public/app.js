import { BrowserMultiFormatReader } from "@zxing/browser";

const app = document.querySelector("#app");
const toast = document.querySelector("#toast");
const zar = new Intl.NumberFormat("en-ZA", { style: "currency", currency: "ZAR" });
const dateFmt = new Intl.DateTimeFormat("en-ZA", { dateStyle: "medium", timeZone: "Africa/Johannesburg" });
let session = null;
let products = [];
let customers = [];
let cart = [];
let activePage = "dashboard";
let editingProductId = null;
let scannerControls = null;
let scannerSession = 0;
let toastTimer;

const esc = (value = "") => String(value).replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));
const money = (cents = 0) => zar.format(Number(cents || 0) / 100);
const date = (value) => {
  if (!value) return "—";
  const normalized = value.includes("T") ? value : value.replace(" ", "T") + "Z";
  return dateFmt.format(new Date(normalized));
};
const initials = (name) => (name || "B").trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();

async function api(path, options = {}) {
  const { headers = {}, ...requestOptions } = options;
  const response = await fetch(`/api${path}`, {
    credentials: "same-origin",
    ...requestOptions,
    headers: { "Content-Type": "application/json", ...headers },
  });
  const result = response.status === 204 ? {} : await response.json();
  if (!response.ok) throw new Error(result.error || "Something went wrong.");
  return result;
}

function notify(message, kind = "success") {
  toast.textContent = message;
  toast.dataset.kind = kind;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 3500);
}

function field(label, name, options = {}) {
  const { type = "text", required = false, value = "", placeholder = "", min, step, help = "" } = options;
  return `<label class="field"><span>${esc(label)}${required ? " <b>*</b>" : ""}</span><input name="${esc(name)}" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}" ${required ? "required" : ""} ${min !== undefined ? `min="${min}"` : ""} ${step ? `step="${step}"` : ""}>${help ? `<small>${esc(help)}</small>` : ""}</label>`;
}

function selectField(label, name, choices, selected = "") {
  return `<label class="field"><span>${esc(label)}</span><select name="${esc(name)}">${choices.map(([value, text]) => `<option value="${esc(value)}" ${value === selected ? "selected" : ""}>${esc(text)}</option>`).join("")}</select></label>`;
}

function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function setupView() {
  app.innerHTML = `<main class="auth-layout">
    <section class="auth-brand"><div class="brand-mark large">B</div><div class="eyebrow">RUSTENBURG · SOUTH AFRICA</div>
      <h1>Your store.<br><span>In good hands.</span></h1><p>One calm, clear place to run BAFANA TUCKSHOP.</p>
      <div class="auth-address">6700 Platinum Village · Gold Avenue<br>Freedom Park · North West · 0299</div></section>
    <section class="auth-panel"><div class="panel-top"><span class="brand-mark">B</span><span class="status-pill"><i></i> Private store setup</span></div>
      <div class="eyebrow">GET STARTED</div><h2>Create your admin account</h2><p class="muted">This first account controls your store. Setup can only be completed once.</p>
      <form id="setupForm" class="stack-form">
        ${field("Your name", "displayName", { required: true, placeholder: "Full name" })}
        ${field("Username", "username", { required: true, placeholder: "e.g. bafana-admin" })}
        ${field("Password", "password", { type: "password", required: true, placeholder: "At least 12 characters", help: "Use a unique password with at least 12 characters." })}
        <button class="button primary full" type="submit">Create secure account <span>→</span></button>
      </form><p class="fineprint">Business data stays in the local database on this server.</p>
    </section></main>`;
  document.querySelector("#setupForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    try {
      const result = await api("/setup", { method: "POST", body: JSON.stringify(formData(event.currentTarget)) });
      session = result.user;
      await showApp();
    } catch (error) { notify(error.message, "error"); button.disabled = false; }
  });
}

function loginView() {
  app.innerHTML = `<main class="auth-layout">
    <section class="auth-brand"><div class="brand-mark large">B</div><div class="eyebrow">RUSTENBURG · SOUTH AFRICA</div>
      <h1>Your store.<br><span>In good hands.</span></h1><p>One calm, clear place to run BAFANA TUCKSHOP.</p>
      <div class="auth-address">6700 Platinum Village · Gold Avenue<br>Freedom Park · North West · 0299</div></section>
    <section class="auth-panel"><div class="panel-top"><span class="brand-mark">B</span><span class="status-pill"><i></i> Secure sign in</span></div>
      <div class="eyebrow">WELCOME BACK</div><h2>Sign in to your store</h2><p class="muted">Use your staff account to continue.</p>
      <form id="loginForm" class="stack-form">
        ${field("Username", "username", { required: true, placeholder: "Your username" })}
        ${field("Password", "password", { type: "password", required: true, placeholder: "Your password" })}
        <button class="button primary full" type="submit">Sign in <span>→</span></button>
      </form><a class="price-check-entry" href="/price-check">Scan a product price without signing in <span>→</span></a><p class="fineprint">BAFANA TUCKSHOP · Freedom Park, Rustenburg</p>
    </section></main>`;
  document.querySelector("#loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    try {
      const result = await api("/login", { method: "POST", body: JSON.stringify(formData(event.currentTarget)) });
      session = result.user;
      await showApp();
    } catch (error) { notify(error.message, "error"); button.disabled = false; }
  });
}

const navigation = [
  { group: "STORE", items: [["dashboard", "⌂", "Overview"], ["pos", "▦", "Point of sale", "F2"], ["products", "▤", "Products"], ["receiving", "↙", "Stock receiving"]] },
  { group: "PEOPLE", items: [["customers", "♙", "Customers"], ["credit", "◷", "Credit book"]] },
];

function shell() {
  const adminItems = [["expenses", "↗", "Expenses"], ["reports", "▥", "Sales reports"]];
  const sidebarNav = [...navigation, ...(session.role === "admin" ? [{ group: "MANAGEMENT", items: adminItems }] : [])];
  app.innerHTML = `<div class="shell">
    <aside class="sidebar" id="sidebar"><a class="wordmark" href="#" data-page="dashboard"><span class="brand-mark">B</span><span><strong>BAFANA</strong><small>TUCKSHOP</small></span></a>
      <div class="store-label"><span class="store-avatar">F</span><span><b>Freedom Park</b><small>Rustenburg, NW</small></span><span class="online-dot"></span></div>
      ${sidebarNav.map((section) => `<div class="nav-group"><span class="nav-caption">${section.group}</span>${section.items.map(([id, icon, label, shortcut]) =>
        `<button class="nav-link ${activePage === id ? "active" : ""}" data-page="${id}"><span class="nav-icon">${icon}</span><span>${label}</span>${shortcut ? `<kbd>${shortcut}</kbd>` : ""}</button>`).join("")}</div>`).join("")}
      <div class="sidebar-bottom"><div class="help-card"><span class="help-icon">✳</span><b>Made for your shop</b><span>South African Rand · SAST</span></div>
        <button class="profile-button" id="profileButton"><span class="avatar">${esc(initials(session.displayName))}</span><span class="profile-copy"><b>${esc(session.displayName)}</b><small>${session.role === "admin" ? "Administrator" : "Cashier"}</small></span><span class="more">···</span></button></div>
    </aside>
    <div class="mobile-scrim" id="mobileScrim"></div>
    <dialog id="barcodeScannerDialog" class="scanner-dialog"><div class="scanner-head"><div><div class="eyebrow">BARCODE SCANNER</div><h2>Scan a barcode</h2></div><button class="dialog-close" type="button" id="closeScanner" aria-label="Close scanner">×</button></div>
      <div class="scanner-preview"><video id="scannerVideo" autoplay playsinline muted></video><span class="scanner-frame"></span></div>
      <p class="scanner-status" id="scannerStatus">Point the rear camera at a product barcode.</p>
      <button class="button secondary full" type="button" id="cancelScanner">Cancel scan</button></dialog>
    <main class="main-area"><header class="topbar"><button class="mobile-menu" id="mobileMenu" aria-label="Open navigation">☰</button>
      <div class="breadcrumb"><span>BAFANA TUCKSHOP</span><b>/</b><strong id="pageCrumb">Overview</strong></div>
      <div class="top-actions"><span class="today-label">${date(new Date().toISOString())}</span><span class="user-chip"><span class="avatar small">${esc(initials(session.displayName))}</span>${esc(session.displayName)}</span><button class="icon-button" id="logoutButton" title="Sign out" aria-label="Sign out">↪</button></div>
    </header><div class="page-wrap"><div id="pageContent"></div></div></main></div>`;
  document.querySelectorAll("[data-page]").forEach((button) => button.addEventListener("click", (event) => {
    event.preventDefault();
    navigate(button.dataset.page);
  }));
  document.querySelector("#logoutButton").addEventListener("click", async () => {
    await api("/logout", { method: "POST", body: "{}" });
    session = null;
    loginView();
  });
  document.querySelector("#mobileMenu").addEventListener("click", () => document.querySelector("#sidebar").classList.add("open"));
  document.querySelector("#mobileScrim").addEventListener("click", () => document.querySelector("#sidebar").classList.remove("open"));
  document.querySelector("#profileButton").addEventListener("click", () => notify("You’re signed in as " + session.role + "."));
  const scannerDialog = document.querySelector("#barcodeScannerDialog");
  document.querySelector("#closeScanner").addEventListener("click", closeBarcodeScanner);
  document.querySelector("#cancelScanner").addEventListener("click", closeBarcodeScanner);
  scannerDialog.addEventListener("cancel", closeBarcodeScanner);
  scannerDialog.addEventListener("close", stopBarcodeCamera);
  window.addEventListener("keydown", (event) => { if (event.key === "F2") { event.preventDefault(); navigate("pos"); } });
}

function navigate(page) {
  activePage = page;
  const title = { dashboard: "Overview", pos: "Point of sale", products: "Products", receiving: "Stock receiving", customers: "Customers", credit: "Credit book", expenses: "Expenses", reports: "Sales reports" }[page] || "Overview";
  document.querySelector("#pageCrumb").textContent = title;
  document.querySelectorAll(".nav-link").forEach((button) => button.classList.toggle("active", button.dataset.page === page));
  document.querySelector("#sidebar").classList.remove("open");
  ({ dashboard: dashboardPage, pos: posPage, products: productsPage, receiving: receivingPage, customers: customersPage, credit: creditPage, expenses: expensesPage, reports: reportsPage }[page] || dashboardPage)();
}

function pageHeader(title, subtitle, action = "") {
  return `<div class="page-heading"><div><div class="eyebrow">BAFANA TUCKSHOP</div><h1>${title}</h1><p>${subtitle}</p></div>${action}</div>`;
}

function emptyState(icon, title, text) {
  return `<div class="empty-state"><span>${icon}</span><b>${title}</b><p>${text}</p></div>`;
}

function stopBarcodeCamera() {
  scannerSession++;
  scannerControls?.stop();
  scannerControls = null;
  const video = document.querySelector("#scannerVideo");
  if (video) video.srcObject = null;
}

function closeBarcodeScanner() {
  const dialog = document.querySelector("#barcodeScannerDialog");
  if (dialog?.open) dialog.close();
  else stopBarcodeCamera();
}

async function openBarcodeScanner(onDetected) {
  const dialog = document.querySelector("#barcodeScannerDialog");
  const status = document.querySelector("#scannerStatus");
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    notify("Camera scanning requires HTTPS. Open this site over HTTPS or use a USB scanner/manual entry.", "error");
    return;
  }
  stopBarcodeCamera();
  dialog.showModal();
  status.textContent = "Requesting camera access…";
  const sessionId = scannerSession;
  try {
    const reader = new BrowserMultiFormatReader(undefined, { delayBetweenScanAttempts: 120 });
    const video = document.querySelector("#scannerVideo");
    video.muted = true;
    status.textContent = "Point the rear camera at a product barcode.";
    let lastBarcode = "";
    let lastBarcodeAt = 0;
    let handlingBarcode = false;
    const controls = await reader.decodeFromConstraints({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
    }, video, async (result, error) => {
      if (sessionId !== scannerSession || !dialog.open) return;
      if (!result) {
        if (error && Date.now() - lastBarcodeAt > 1000) lastBarcode = "";
        return;
      }
      const value = result.getText().trim();
      if (!value || value === lastBarcode || handlingBarcode) return;
      lastBarcode = value;
      lastBarcodeAt = Date.now();
      handlingBarcode = true;
      status.textContent = `Barcode detected: ${value}`;
      try {
        const closeAfterScan = await onDetected(value);
        if (closeAfterScan && dialog.open) closeBarcodeScanner();
        else handlingBarcode = false;
      } catch (error) {
        handlingBarcode = false;
        status.textContent = error.message || "Could not use that barcode. Try again.";
      }
    });
    if (sessionId !== scannerSession || !dialog.open) controls.stop();
    else scannerControls = controls;
  } catch (error) {
    if (sessionId !== scannerSession) return;
    status.textContent = error.name === "NotAllowedError"
      ? "Camera permission was denied. Allow camera access for this site in your browser settings, then try again."
      : error.name === "NotFoundError" || error.name === "OverconstrainedError"
        ? "No usable camera was found. Check that your phone camera is available."
        : error.name === "NotReadableError"
          ? "The camera is busy in another app. Close other camera apps and try again."
          : `Could not start the camera: ${error.message || "check camera permission and try again."}`;
  }
}

function priceCheckView() {
  app.innerHTML = `<main class="price-check-page"><header class="price-check-header"><a class="wordmark" href="/"><span class="brand-mark">B</span><span><strong>BAFANA TUCKSHOP</strong><small>PRICE CHECK</small></span></a><a class="button secondary" href="/">Staff sign in</a></header>
    <section class="price-check-card"><span class="eyebrow">STAFF PRICE CHECKER</span><h1>Check a product price</h1><p>Scan a barcode or enter it below to see the product name and current selling price. This tool cannot make sales.</p>
      <form id="priceCheckForm"><label class="field"><span>Product barcode</span><input id="priceCheckBarcode" name="barcode" inputmode="numeric" autocomplete="off" placeholder="Scan or enter barcode" required></label>
        <div class="price-check-actions"><button class="button primary" type="submit">Check price</button><button class="button secondary" id="priceCheckScan" type="button">▣ Scan with camera</button></div></form>
      <div id="priceCheckResult" class="price-check-result" aria-live="polite"><span class="price-check-placeholder">Product name and price will appear here.</span></div>
      <p class="price-check-note">No sign-in required · No stock or customer information shown · No sale is recorded</p></section>
    <dialog id="barcodeScannerDialog" class="scanner-dialog"><div class="scanner-head"><div><div class="eyebrow">BARCODE SCANNER</div><h2>Scan a barcode</h2></div><button class="dialog-close" type="button" id="closeScanner" aria-label="Close scanner">×</button></div>
      <div class="scanner-preview"><video id="scannerVideo" autoplay playsinline muted></video><span class="scanner-frame"></span></div>
      <p class="scanner-status" id="scannerStatus">Point the rear camera at a product barcode.</p>
      <button class="button secondary full" type="button" id="cancelScanner">Cancel scan</button></dialog></main>`;
  const form = document.querySelector("#priceCheckForm");
  const input = document.querySelector("#priceCheckBarcode");
  const scannerDialog = document.querySelector("#barcodeScannerDialog");
  const lookup = async (barcode) => {
    const result = document.querySelector("#priceCheckResult");
    const value = barcode.trim();
    if (!value) {
      result.innerHTML = `<span class="price-check-error">Enter or scan a barcode.</span>`;
      return;
    }
    result.innerHTML = `<span class="price-check-placeholder">Looking up barcode…</span>`;
    try {
      const { product } = await api(`/public/price-check?barcode=${encodeURIComponent(value)}`);
      result.innerHTML = `<div class="price-check-product"><span class="eyebrow">PRODUCT FOUND</span><h2>${esc(product.name)}</h2><strong>${money(product.price_cents)}</strong></div>`;
    } catch (error) {
      result.innerHTML = `<span class="price-check-error">${esc(error.message)}</span>`;
    }
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    lookup(input.value);
  });
  document.querySelector("#priceCheckScan").addEventListener("click", () => openBarcodeScanner(async (barcode) => {
    input.value = barcode;
    await lookup(barcode);
    return true;
  }));
  document.querySelector("#closeScanner").addEventListener("click", closeBarcodeScanner);
  document.querySelector("#cancelScanner").addEventListener("click", closeBarcodeScanner);
  scannerDialog.addEventListener("cancel", closeBarcodeScanner);
  scannerDialog.addEventListener("close", stopBarcodeCamera);
}

async function dashboardPage() {
  const host = document.querySelector("#pageContent");
  host.innerHTML = `<div class="loading-line"></div>`;
  try {
    const { stats, recent, topProducts } = await api("/dashboard");
    host.innerHTML = `${pageHeader(`Good ${new Date().getHours() < 12 ? "morning" : "day"}, ${esc(session.displayName.split(" ")[0])} <span class="wave">✳</span>`, "Here’s what’s happening at your store today.", `<button class="button primary" data-action="pos">＋ New sale</button>`)}
      <div class="welcome-note"><span class="welcome-icon">✳</span><span><b>Your store, at a glance</b><small>Numbers update automatically as you make sales and receive stock.</small></span><span class="note-date">${dateFmt.format(new Date())}</span></div>
      <div class="stats-grid">
        ${statCard("Today’s sales", money(stats.today_sales), `${stats.today_count} transaction${stats.today_count === 1 ? "" : "s"}`, "↗", "green")}
        ${statCard("This month", money(stats.month_sales), "Sales recorded this month", "◷", "blue")}
        ${session.role === "admin" ? statCard("Today’s gross profit", money(stats.today_profit), "Sales less recorded product cost", "⌁", "gold") : statCard("Active customers", Number(stats.customers || 0).toLocaleString("en-ZA"), "Customer records on file", "♙", "purple")}
        ${session.role === "admin" ? statCard("Customer credit", money(stats.outstanding_credit), `${stats.customers} active customer${stats.customers === 1 ? "" : "s"}`, "♙", "purple") : statCard("Today’s transactions", Number(stats.today_count || 0).toLocaleString("en-ZA"), "Completed sales today", "⌁", "gold")}
      </div>
      <div class="stats-grid compact-stats">
        ${statCard("Products in stock", Number(stats.units || 0).toLocaleString("en-ZA"), `${stats.product_count} active products`, "▤", "blue")}
        ${statCard("Low stock", Number(stats.low_stock || 0).toLocaleString("en-ZA"), "At or below minimum level", "!", "gold")}
        ${statCard("Out of stock", Number(stats.out_of_stock || 0).toLocaleString("en-ZA"), "Needs replenishment", "×", "red")}
        ${session.role === "admin" ? statCard("Expenses · month", money(stats.month_expenses), "Recorded operating expenses", "↘", "red") : statCard("Stock value", "Hidden", "Admin-only financial information", "◈", "purple")}
      </div>
      <div class="content-grid"><section class="panel"><div class="panel-heading"><div><h2>Recent transactions</h2><p>Your latest completed sales</p></div><button class="text-button" data-action="reports">View reports <span>→</span></button></div>
        ${recent.length ? `<div class="table-wrap"><table><thead><tr><th>REFERENCE</th><th>CUSTOMER</th><th>CASHIER</th><th>DATE</th><th class="right">TOTAL</th></tr></thead><tbody>${recent.map((sale) => `<tr><td><span class="ref-cell">${esc(sale.reference)}</span></td><td>${esc(sale.customer_name || "Walk-in")}</td><td>${esc(sale.display_name)}</td><td>${date(sale.created_at)}</td><td class="right amount">${money(sale.total_cents)}</td></tr>`).join("")}</tbody></table></div>` : emptyState("▦", "No sales yet", "Completed sales will appear here. Start your first checkout from Point of sale.")}</section>
        <section class="panel top-products"><div class="panel-heading"><div><h2>Best sellers</h2><p>By units · last 30 days</p></div><span class="tag">30 DAYS</span></div>
          ${topProducts.length ? `<div class="seller-list">${topProducts.map((product, index) => `<div class="seller-row"><span class="rank">${String(index + 1).padStart(2, "0")}</span><span class="seller-name"><b>${esc(product.name)}</b><small>${product.quantity} units sold</small></span>${session.role === "admin" ? `<b class="amount">${money(product.sales_cents)}</b>` : ""}</div>`).join("")}</div>` : emptyState("✳", "No product sales yet", "Once you check out products, your top sellers show here.")}</section></div>
      <div class="footer-note"><span>●</span> Connected to your store database <span class="footer-separator">·</span> Currency: ZAR <span class="footer-separator">·</span> Time zone: Africa/Johannesburg</div>`;
    host.querySelectorAll("[data-action]").forEach((button) => button.addEventListener("click", () => navigate(button.dataset.action)));
  } catch (error) { host.innerHTML = emptyState("!", "Could not load dashboard", esc(error.message)); }
}

function statCard(title, value, foot, icon, color) {
  return `<article class="stat-card"><div class="stat-top"><span>${title}</span><i class="stat-icon ${color}">${icon}</i></div><strong>${value}</strong><small>${foot}</small></article>`;
}

async function getProducts(search = "") {
  const result = await api(`/products?search=${encodeURIComponent(search)}`);
  products = result.products;
  return products;
}

async function posPage() {
  const host = document.querySelector("#pageContent");
  await Promise.all([getProducts(), api("/customers").then((r) => { customers = r.customers; })]);
  host.innerHTML = `${pageHeader("Point of sale", "Scan, add items and take payment. Stock updates when a sale completes.", `<span class="shortcut-hint"><kbd>F2</kbd> Start a sale</span>`)}
    <div class="pos-layout"><section class="panel pos-catalog"><div class="pos-search"><span>⌕</span><input id="posSearch" placeholder="Search or scan barcode…" autocomplete="off"><kbd>↵</kbd><button class="button secondary scan-button" id="scanSaleBarcode" type="button">▣ Scan</button></div>
      <div class="catalog-label"><span>PRODUCTS</span><span id="productResultCount">${products.length} available</span></div><div class="product-pick-list" id="posProducts">${productPicks(products)}</div>
    </section><section class="panel cart-panel"><div class="cart-head"><div><h2>Current sale</h2><p>Walk-in customer</p></div><button class="icon-button subtle" id="clearCart" title="Clear sale">⌫</button></div>
      <div class="cart-customer"><label for="saleCustomer">Customer</label><select id="saleCustomer"><option value="">Walk-in customer</option>${customers.map((customer) => `<option value="${customer.id}">${esc(customer.name)} · ${esc(customer.phone)}</option>`).join("")}</select></div>
      <div class="cart-lines" id="cartLines"></div>
      <div class="cart-bottom"><div class="cart-subtotal"><span>Subtotal</span><b id="cartSubtotal">R0.00</b></div>
        ${session.role === "admin" ? `<label class="discount-field">Discount <span>R</span><input id="discountInput" type="number" min="0" step="0.01" value="0.00"></label>` : ""}
        <div class="cart-total"><span>Total due</span><strong id="cartTotal">R0.00</strong></div>
        <div class="payment-controls" id="paymentRows"><div class="payment-row">
          ${selectField("Payment method", "method", [["cash","Cash"],["card","Card"],["eft","EFT"],...(session.role === "admin" ? [["credit","Customer credit"]] : [])])}
          <label class="field"><span class="payment-amount-label">Amount received</span><div class="money-input"><i>R</i><input class="payment-amount" name="amount" type="number" min="0" step="0.01" placeholder="0.00"></div></label>
        </div></div>
        <div class="payment-extras"><button class="text-button" type="button" id="addSplitPayment">＋ Add another payment method</button><label class="field due-date-field" hidden><span>Payment due date</span><input id="dueDate" type="date"></label></div>
        <button class="button primary full checkout-button" id="completeSale">Complete sale <span>→</span></button><div class="checkout-hint">Payment is recorded securely · Stock updates after checkout</div>
      </div></section></div>`;
  const search = host.querySelector("#posSearch");
  host.querySelector("#scanSaleBarcode").addEventListener("click", () => openBarcodeScanner((barcode) => {
    const product = products.find((item) => item.barcode === barcode || item.sku === barcode);
    if (!product) {
      notify(`No product found for barcode ${barcode}. Add it in Products first.`, "error");
      return false;
    }
    addToCart(product.id);
    return true;
  }));
  search.addEventListener("input", () => {
    const filtered = products.filter((p) => `${p.name} ${p.barcode || ""} ${p.sku || ""}`.toLowerCase().includes(search.value.toLowerCase()));
    host.querySelector("#posProducts").innerHTML = productPicks(filtered);
    host.querySelector("#productResultCount").textContent = `${filtered.length} available`;
    bindProductPicks(host.querySelector("#posProducts"));
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      const exact = products.find((p) => p.barcode === search.value.trim() || p.sku === search.value.trim());
      if (exact) { addToCart(exact.id); search.value = ""; search.dispatchEvent(new Event("input")); }
    }
  });
  bindProductPicks(host.querySelector("#posProducts"));
  host.querySelector("#clearCart").addEventListener("click", () => { cart = []; renderCart(); });
  host.querySelector("#paymentRows").addEventListener("change", paymentMethodChanged);
  host.querySelector("#paymentRows").addEventListener("input", (event) => {
    if (event.target.classList.contains("payment-amount")) event.target.dataset.manual = "1";
  });
  host.querySelector("#addSplitPayment").addEventListener("click", addSplitPayment);
  host.querySelector("#saleCustomer").addEventListener("change", paymentMethodChanged);
  host.querySelector("#discountInput")?.addEventListener("input", renderCart);
  host.querySelector("#completeSale").addEventListener("click", completeSale);
  renderCart();
  search.focus();
}

function productPicks(items) {
  return items.length ? items.map((product) => `<button class="product-pick" data-product="${product.id}" ${product.stock_qty < 1 ? "disabled" : ""}>
    ${product.image_url ? `<img class="product-pick-image" src="${esc(product.image_url)}" alt="" loading="lazy">` : `<span class="product-initial">${esc(initials(product.name))}</span>`}<span class="pick-copy"><b>${esc(product.name)}</b><small>${esc(product.barcode || product.sku || product.category)}</small></span>
    <span class="pick-price"><b>${money(product.price_cents)}</b><small>${product.stock_qty} in stock</small></span><span class="pick-add">＋</span></button>`).join("")
    : emptyState("⌕", "No products found", "Try another name, SKU or barcode.");
}

function bindProductPicks(container) {
  container.querySelectorAll("[data-product]").forEach((button) => button.addEventListener("click", () => addToCart(Number(button.dataset.product))));
}

function addToCart(productId) {
  const product = products.find((item) => item.id === productId);
  const found = cart.find((item) => item.id === productId);
  if (found) {
    if (found.quantity >= product.stock_qty) return notify("There isn’t enough stock for another unit.", "error");
    found.quantity++;
  } else cart.push({ id: product.id, name: product.name, price: product.price_cents, quantity: 1, stock: product.stock_qty });
  renderCart();
}

function renderCart() {
  const lines = document.querySelector("#cartLines");
  if (!lines) return;
  const subtotal = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const discount = Math.max(0, Math.round(Number(document.querySelector("#discountInput")?.value || 0) * 100));
  lines.innerHTML = cart.length ? cart.map((item) => `<div class="cart-line"><div class="line-copy"><b>${esc(item.name)}</b><small>${money(item.price)} each</small></div>
    <div class="quantity-control"><button data-quantity="${item.id}" data-delta="-1" aria-label="Decrease quantity">−</button><span>${item.quantity}</span><button data-quantity="${item.id}" data-delta="1" aria-label="Increase quantity">+</button></div>
    <b class="line-total">${money(item.price * item.quantity)}</b><button class="remove-line" data-remove="${item.id}" aria-label="Remove item">×</button></div>`).join("")
    : emptyState("▤", "Your basket is empty", "Scan a barcode or choose a product to begin.");
  lines.querySelectorAll("[data-quantity]").forEach((button) => button.addEventListener("click", () => {
    const line = cart.find((item) => item.id === Number(button.dataset.quantity));
    const delta = Number(button.dataset.delta);
    if (delta > 0 && line.quantity >= line.stock) return notify("There isn’t enough stock for another unit.", "error");
    line.quantity += delta;
    if (!line.quantity) cart = cart.filter((item) => item.id !== line.id);
    renderCart();
  }));
  lines.querySelectorAll("[data-remove]").forEach((button) => button.addEventListener("click", () => {
    cart = cart.filter((item) => item.id !== Number(button.dataset.remove));
    renderCart();
  }));
  document.querySelector("#cartSubtotal").textContent = money(subtotal);
  document.querySelector("#cartTotal").textContent = money(Math.max(0, subtotal - Math.min(discount, subtotal)));
  const firstAmount = document.querySelector(".payment-amount");
  const total = Math.max(0, subtotal - Math.min(discount, subtotal));
  if (firstAmount && firstAmount.dataset.manual !== "1") firstAmount.value = (total / 100).toFixed(2);
  paymentMethodChanged();
}

function addSplitPayment() {
  const row = document.createElement("div");
  row.className = "payment-row";
  row.innerHTML = `${selectField("Payment method", "method", [["cash","Cash"],["card","Card"],["eft","EFT"],...(session.role === "admin" ? [["credit","Customer credit"]] : [])])}
    <label class="field"><span class="payment-amount-label">Amount paid</span><div class="money-input"><i>R</i><input class="payment-amount" name="amount" type="number" min="0" step="0.01" placeholder="0.00"></div></label>
    <button class="remove-payment" type="button" aria-label="Remove payment method">×</button>`;
  document.querySelector("#paymentRows").append(row);
  row.querySelector(".remove-payment").addEventListener("click", () => { row.remove(); paymentMethodChanged(); });
  row.addEventListener("change", paymentMethodChanged);
  row.addEventListener("input", (event) => {
    if (event.target.classList.contains("payment-amount")) event.target.dataset.manual = "1";
  });
  paymentMethodChanged();
}

function paymentMethodChanged() {
  const rows = [...(document.querySelectorAll(".payment-row") || [])];
  const hasCredit = rows.some((row) => row.querySelector('[name="method"]').value === "credit");
  const customerId = document.querySelector("#saleCustomer")?.value;
  rows.forEach((row) => {
    const method = row.querySelector('[name="method"]').value;
    row.querySelector(".payment-amount-label").textContent = method === "credit" ? "Charge to account" : method === "cash" ? "Cash received" : "Amount paid";
  });
  const dueField = document.querySelector(".due-date-field");
  if (dueField) dueField.hidden = !hasCredit;
  if (hasCredit && !customerId) {
    document.querySelector("#saleCustomer").classList.add("needs-value");
  } else document.querySelector("#saleCustomer")?.classList.remove("needs-value");
}

async function completeSale() {
  if (!cart.length) return notify("Add products to the sale first.", "error");
  const subtotal = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const discount = Math.min(subtotal, Math.max(0, Math.round(Number(document.querySelector("#discountInput")?.value || 0) * 100)));
  const total = subtotal - discount;
  const payments = [...document.querySelectorAll(".payment-row")].map((row) => ({
    method: row.querySelector('[name="method"]').value,
    amount: Number(row.querySelector(".payment-amount").value),
  }));
  const customerId = document.querySelector("#saleCustomer").value;
  if (payments.some((payment) => !Number.isFinite(payment.amount) || payment.amount <= 0)) return notify("Enter a valid amount for each payment method.", "error");
  if (payments.some((payment) => payment.method === "credit") && !customerId) return notify("Choose a customer before charging their account.", "error");
  const nonCashTotal = Math.round(payments.filter((payment) => payment.method !== "cash").reduce((sum, payment) => sum + payment.amount, 0) * 100);
  const cashTotal = Math.round(payments.filter((payment) => payment.method === "cash").reduce((sum, payment) => sum + payment.amount, 0) * 100);
  if (nonCashTotal > total || nonCashTotal + cashTotal < total) return notify("Payment amounts do not cover the sale total.", "error");
  const button = document.querySelector("#completeSale");
  button.disabled = true;
  try {
    const payload = { items: cart.map(({ id, quantity }) => ({ productId: id, quantity })),
      payments, customerId: customerId ? Number(customerId) : null,
      discount: discount / 100,
      dueDate: document.querySelector("#dueDate")?.value || null };
    const requestBody = JSON.stringify(payload);
    const signature = requestBody;
    let pendingSale = null;
    try { pendingSale = JSON.parse(sessionStorage.getItem("bafana-pending-sale") || "null"); } catch { sessionStorage.removeItem("bafana-pending-sale"); }
    const idempotencyKey = pendingSale?.signature === signature ? pendingSale.key : crypto.randomUUID();
    sessionStorage.setItem("bafana-pending-sale", JSON.stringify({ signature, key: idempotencyKey }));
    const result = await api("/sales", { method: "POST", headers: { "Idempotency-Key": idempotencyKey }, body: requestBody });
    sessionStorage.removeItem("bafana-pending-sale");
    showReceipt(result.sale);
    cart = [];
    await posPage();
    notify(`Sale ${result.sale.reference} completed.`);
    if (result.sale.change_cents) notify(`Sale ${result.sale.reference} · Change due ${money(result.sale.change_cents)}.`);
  } catch (error) { notify(error.message, "error"); button.disabled = false; }
}

function showReceipt(sale) {
  const rows = sale.items.map((item) => `<tr><td>${esc(item.name)} × ${item.quantity}</td><td>${money(item.unit_price_cents * item.quantity)}</td></tr>`).join("");
  const popup = window.open("", "_blank", "width=420,height=700");
  if (!popup) return notify(`Sale completed: ${sale.reference}. Allow pop-ups to print the receipt.`);
  popup.document.write(`<!doctype html><html><head><title>${esc(sale.reference)} · BAFANA TUCKSHOP</title><style>body{font:14px Arial,sans-serif;max-width:360px;margin:24px auto;color:#202820}h1{font-size:20px}p{line-height:1.5;color:#555}table{width:100%;border-collapse:collapse}td{padding:8px 0;border-bottom:1px dashed #ddd}td:last-child{text-align:right}.total{font-size:18px;font-weight:bold;text-align:right;margin-top:18px}.change{text-align:right;color:#555}.thanks{text-align:center;margin-top:28px}</style></head><body><h1>BAFANA TUCKSHOP</h1><p>6700 Platinum Village, Gold Avenue<br>Freedom Park, Rustenburg, North West 0299<br>0738242500 / 0699546073<br>fishal143@gmail.com</p><hr><p>Receipt: ${esc(sale.reference)}<br>${dateFmt.format(new Date())}</p><table>${rows}</table><div class="total">Total ${money(sale.total_cents)}</div>${sale.change_cents ? `<p class="change">Change due ${money(sale.change_cents)}</p>` : ""}<p class="thanks">Thank you for shopping with us.</p><script>window.print()<\/script></body></html>`);
  popup.document.close();
}

async function productsPage() {
  await getProducts();
  const host = document.querySelector("#pageContent");
  host.innerHTML = `${pageHeader("Products", "Manage the products, prices and stock on your shelves.", session.role === "admin" ? `<button class="button primary" id="addProductBtn">＋ Add product</button>` : "")}
    <section class="panel"><div class="panel-toolbar"><label class="search-box"><span>⌕</span><input id="productSearch" placeholder="Search name, SKU or barcode"></label><span class="toolbar-count">${products.length} products</span></div>
      <div class="table-wrap"><table><thead><tr><th>PRODUCT</th><th>BARCODE / SKU</th><th>CATEGORY</th><th>STOCK</th>${session.role === "admin" ? "<th>BUY PRICE</th>" : ""}<th>SELL PRICE</th>${session.role === "admin" ? "<th></th>" : ""}</tr></thead><tbody id="productRows">${products.length ? productRows(products) : `<tr><td colspan="7">${emptyState("▤", "No products added", "Add your product catalogue to start tracking inventory.")}</td></tr>`}</tbody></table></div></section>
    <dialog id="productDialog"><form id="productForm" method="dialog"><div class="dialog-head"><div><div class="eyebrow">PRODUCT CATALOGUE</div><h2>Add a product</h2></div><button type="button" class="dialog-close" data-close>×</button></div>
      <div class="image-upload-field"><span class="image-upload-title">Product image <small>Optional</small></span><div class="image-upload-control"><button type="button" class="button secondary" id="chooseProductImage">＋ Add product image</button><input id="productImageFile" type="file" accept="image/jpeg,image/png,image/webp" hidden><span class="image-upload-hint">JPEG, PNG or WebP · maximum 512 KB</span></div><span class="image-preview-wrap" id="productImagePreviewWrap" hidden><img id="productImagePreview" alt="Product image preview"><button type="button" class="button tiny secondary" id="removeProductImage">Remove image</button></span><input type="hidden" name="imageData" value=""></div>
      <div class="form-grid">${field("Product name", "name", { required: true, placeholder: "e.g. Maize meal 2.5kg" })}<label class="field"><span>Barcode</span><div class="barcode-entry"><input name="barcode" placeholder="Scan or enter barcode" autocomplete="off"><button type="button" class="button secondary scan-button" id="scanProductBarcode">▣ Scan</button></div></label>${field("SKU", "sku", { placeholder: "Optional internal code" })}${field("Category", "category", { value: "Groceries" })}${field("Brand", "brand", { placeholder: "Optional" })}${field("Purchase price (R)", "purchasePrice", { type: "number", required: true, min: "0", step: "0.01", value: "0.00" })}${field("Selling price (R)", "sellingPrice", { type: "number", required: true, min: "0.01", step: "0.01" })}${field("Opening stock", "stockQuantity", { type: "number", min: "0", step: "1", value: "0" })}${field("Low stock alert at", "minimumStock", { type: "number", min: "0", step: "1", value: "5" })}${field("Supplier", "supplier", { placeholder: "Supplier name" })}${field("Expiry date", "expiryDate", { type: "date" })}</div>
      <div class="dialog-actions"><button type="button" class="button secondary" data-close>Cancel</button><button class="button primary">Save product</button></div></form></dialog>`;
  host.querySelector("#productSearch").addEventListener("input", async (event) => {
    await getProducts(event.target.value);
    host.querySelector("#productRows").innerHTML = products.length ? productRows(products) : `<tr><td colspan="7">${emptyState("⌕", "No matching products", "Try a different search.")}</td></tr>`;
    host.querySelector(".toolbar-count").textContent = `${products.length} products`;
    bindProductActions(host);
  });
  bindProductActions(host);
  host.querySelector("#addProductBtn")?.addEventListener("click", () => {
    editingProductId = null;
    host.querySelector("#productForm").reset();
    host.querySelector("#productForm").elements.stockQuantity.disabled = false;
    host.querySelector("#productForm").elements.minimumStock.value = 5;
    host.querySelector("#productForm").elements.stockQuantity.value = 0;
    host.querySelector("#productForm").elements.purchasePrice.value = "0.00";
    setProductImagePreview("");
    host.querySelector("#productDialog h2").textContent = "Add a product";
    host.querySelector("#productDialog .dialog-actions .button.primary").textContent = "Save product";
    host.querySelector("#productDialog").showModal();
  });
  host.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", () => host.querySelector("#productDialog").close()));
  host.querySelector("#scanProductBarcode").addEventListener("click", () => openBarcodeScanner((barcode) => {
    host.querySelector("#productForm").elements.barcode.value = barcode;
    host.querySelector("#productForm").elements.name.focus();
    return true;
  }));
  host.querySelector("#chooseProductImage").addEventListener("click", () => host.querySelector("#productImageFile").click());
  host.querySelector("#productImageFile").addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 512 * 1024) {
      event.target.value = "";
      notify("Choose a JPEG, PNG or WebP image up to 512 KB.", "error");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setProductImagePreview(String(reader.result));
    reader.onerror = () => notify("Could not read the selected image.", "error");
    reader.readAsDataURL(file);
  });
  host.querySelector("#removeProductImage").addEventListener("click", () => {
    host.querySelector("#productImageFile").value = "";
    setProductImagePreview("", "", true);
  });
  host.querySelector("#productForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const form = event.currentTarget;
      const values = formData(form);
      if (form.dataset.imageDirty !== "true") delete values.imageData;
      for (const key of ["purchasePrice", "sellingPrice", "stockQuantity", "minimumStock"]) values[key] = Number(values[key] || 0);
      if (editingProductId) {
        await api(`/products/${editingProductId}`, { method: "PATCH", body: JSON.stringify(values) });
      } else {
        await api("/products", { method: "POST", body: JSON.stringify(values) });
      }
      host.querySelector("#productDialog").close();
      notify(editingProductId ? "Product details updated." : "Product added to your catalogue.");
      editingProductId = null;
      form.dataset.imageDirty = "false";
      productsPage();
    } catch (error) { notify(error.message, "error"); }
  });
}

function setProductImagePreview(imageData, previewUrl = imageData, dirty = true) {
  const form = document.querySelector("#productForm");
  if (!form) return;
  form.elements.imageData.value = imageData;
  form.dataset.imageDirty = String(dirty);
  const wrap = form.querySelector("#productImagePreviewWrap");
  wrap.hidden = !previewUrl;
  const preview = form.querySelector("#productImagePreview");
  if (previewUrl) preview.src = previewUrl;
  else preview.removeAttribute("src");
}

function productRows(items) {
  return items.map((product) => `<tr><td><div class="table-product">${product.image_url ? `<img class="product-thumb" src="${esc(product.image_url)}" alt="" loading="lazy">` : `<span class="product-initial small">${esc(initials(product.name))}</span>`}<span><b>${esc(product.name)}</b><small>${esc(product.brand || "—")}</small></span></div></td>
    <td class="muted-cell">${esc(product.barcode || "—")}<br>${esc(product.sku || "")}</td><td>${esc(product.category)}</td><td><span class="stock-pill ${product.stock_qty === 0 ? "out" : product.stock_qty <= product.min_stock ? "low" : ""}">${product.stock_qty} ${product.stock_qty <= product.min_stock ? `<i>${product.stock_qty === 0 ? "Out" : "Low"}</i>` : ""}</span></td>
    ${session.role === "admin" ? `<td>${money(product.cost_cents)}</td>` : ""}<td class="amount">${money(product.price_cents)}</td>${session.role === "admin" ? `<td><button class="button tiny secondary" data-edit="${product.id}">Edit</button> <button class="icon-button subtle adjust-stock" data-adjust="${product.id}" title="Adjust stock">±</button> <button class="button tiny secondary archive-product" data-archive="${product.id}">Archive</button></td>` : ""}</tr>`).join("");
}

function bindProductActions(host) {
  host.querySelectorAll("[data-edit]").forEach((button) => button.addEventListener("click", () => {
    const product = products.find((item) => item.id === Number(button.dataset.edit));
    if (!product) return;
    const form = host.querySelector("#productForm");
    editingProductId = product.id;
    form.elements.name.value = product.name;
    form.elements.barcode.value = product.barcode || "";
    form.elements.sku.value = product.sku || "";
    form.elements.category.value = product.category;
    form.elements.brand.value = product.brand;
    form.elements.purchasePrice.value = (product.cost_cents / 100).toFixed(2);
    form.elements.sellingPrice.value = (product.price_cents / 100).toFixed(2);
    form.elements.minimumStock.value = product.min_stock;
    form.elements.supplier.value = product.supplier || "";
    form.elements.expiryDate.value = product.expires_on || "";
    setProductImagePreview("", product.image_url || "", false);
    form.elements.stockQuantity.disabled = true;
    host.querySelector("#productDialog h2").textContent = "Edit product";
    host.querySelector("#productDialog .dialog-actions .button.primary").textContent = "Save changes";
    host.querySelector("#productDialog").showModal();
  }));
  const dialog = host.querySelector("#productDialog");
  if (dialog && !dialog.dataset.resetListener) {
    dialog.dataset.resetListener = "true";
    dialog.addEventListener("close", () => {
      const stockField = host.querySelector("#productForm")?.elements.stockQuantity;
      if (stockField) stockField.disabled = false;
      editingProductId = null;
    });
  }
  host.querySelectorAll("[data-adjust]").forEach((button) => button.addEventListener("click", async () => {
    const raw = window.prompt("Enter a positive number to add stock or a negative number to remove stock. The result cannot be negative.");
    if (raw === null || !/^-?\d+$/.test(raw) || Number(raw) === 0) return;
    const note = window.prompt("Reason for this stock adjustment:");
    if (note === null || !note.trim()) return notify("Enter a reason for the stock adjustment.", "error");
    try {
      await api(`/products/${button.dataset.adjust}/adjust`, { method: "POST", body: JSON.stringify({ quantityDelta: Number(raw), note }) });
      notify("Stock adjustment recorded.");
      productsPage();
    } catch (error) { notify(error.message, "error"); }
  }));
  host.querySelectorAll("[data-archive]").forEach((button) => button.addEventListener("click", async () => {
    const product = products.find((item) => item.id === Number(button.dataset.archive));
    if (!window.confirm(`Archive ${product?.name || "this product"}? Historical sales will remain available.`)) return;
    try {
      await api(`/products/${button.dataset.archive}/archive`, { method: "POST", body: "{}" });
      notify("Product archived.");
      productsPage();
    } catch (error) { notify(error.message, "error"); }
  }));
}

function receivingPage() {
  const host = document.querySelector("#pageContent");
  getProducts().then(() => {
    host.innerHTML = `${pageHeader("Stock receiving", "Record supplier deliveries and update inventory safely.", "")}
      <div class="two-column"><section class="panel"><div class="panel-heading"><div><h2>New stock delivery</h2><p>Stock only changes after you save the delivery.</p></div><span class="tag green-tag">INVENTORY</span></div>
        <form id="receivingForm"><div class="form-grid">${field("Supplier", "supplierName", { placeholder: "Supplier or wholesaler" })}${field("Supplier invoice number", "invoiceNumber", { placeholder: "Optional reference" })}</div>
          <div class="receive-add-row"><div class="receive-product-field">${selectField("Product", "productId", products.map((p) => [String(p.id), `${p.name} · ${p.stock_qty} in stock`]))}<button class="button secondary scan-button" type="button" id="scanReceivingBarcode">▣ Scan barcode</button></div>${field("Qty received", "quantity", { type: "number", min: "1", step: "1", value: "1", required: true })}${field("Purchase price (R)", "purchasePrice", { type: "number", min: "0", step: "0.01", value: "0.00", required: true })}</div>
          ${field("New selling price (R)", "sellingPrice", { type: "number", min: "0", step: "0.01", placeholder: "Leave blank to keep current price" })}
          <button class="button primary" type="button" id="addReceivingLine">Add to delivery <span>＋</span></button>
          <div class="receive-lines" id="receivingLines">${emptyState("↙", "No products added", "Add each item from the supplier delivery.")}</div>
          <div class="dialog-actions"><span class="muted" id="receivingLineCount">0 items</span><button class="button primary" id="saveReceiving">Save delivery</button></div>
        </form></section><section class="panel" id="receivingHistory"><div class="panel-heading"><div><h2>Recent deliveries</h2><p>Stock receipt history</p></div></div><div class="loading-line"></div></section></div>`;
    let lines = [];
    const form = host.querySelector("#receivingForm");
    host.querySelector("#scanReceivingBarcode").addEventListener("click", () => openBarcodeScanner((barcode) => {
      const product = products.find((item) => item.barcode === barcode || item.sku === barcode);
      if (!product) {
        notify(`No product found for barcode ${barcode}. Add it in Products first.`, "error");
        return false;
      }
      form.elements.productId.value = String(product.id);
      form.elements.purchasePrice.value = (product.cost_cents / 100).toFixed(2);
      form.elements.sellingPrice.value = (product.price_cents / 100).toFixed(2);
      form.elements.quantity.focus();
      return true;
    }));
    const redraw = () => {
      host.querySelector("#receivingLineCount").textContent = `${lines.reduce((sum, line) => sum + line.quantity, 0)} units · ${lines.length} products`;
      host.querySelector("#receivingLines").innerHTML = lines.length ? lines.map((line, index) => `<div class="receive-line"><span><b>${esc(line.name)}</b><small>${line.quantity} units × ${money(line.cost)}</small></span><b>${money(line.quantity * line.cost)}</b><button type="button" data-remove-line="${index}">×</button></div>`).join("") : emptyState("↙", "No products added", "Add each item from the supplier delivery.");
      host.querySelectorAll("[data-remove-line]").forEach((button) => button.addEventListener("click", () => { lines.splice(Number(button.dataset.removeLine), 1); redraw(); }));
    };
    host.querySelector("#addReceivingLine").addEventListener("click", () => {
      const values = formData(form);
      const product = products.find((p) => p.id === Number(values.productId));
      const quantity = Number(values.quantity);
      const cost = Math.round(Number(values.purchasePrice) * 100);
      if (!product || !Number.isInteger(quantity) || quantity < 1 || !Number.isFinite(cost) || cost < 0) return notify("Enter a product, whole quantity and valid cost.", "error");
      lines.push({ productId: product.id, name: product.name, quantity, purchasePrice: Number(values.purchasePrice), sellingPrice: values.sellingPrice ? Number(values.sellingPrice) : null, cost });
      form.querySelector('[name="quantity"]').value = "1";
      redraw();
    });
    form.addEventListener("submit", (event) => event.preventDefault());
    host.querySelector("#saveReceiving").addEventListener("click", async (event) => {
      event.preventDefault();
      if (!lines.length) return notify("Add at least one product to the delivery.", "error");
      const fields = formData(form);
      try {
        const result = await api("/receivings", { method: "POST", body: JSON.stringify({ supplierName: fields.supplierName, invoiceNumber: fields.invoiceNumber,
          items: lines.map(({ productId, quantity, purchasePrice, sellingPrice }) => ({ productId, quantity, purchasePrice, sellingPrice })) }) });
        notify(`Delivery ${result.reference} recorded. Stock has been updated.`);
        receivingPage();
      } catch (error) { notify(error.message, "error"); }
    });
    api("/receivings").then(({ receivings }) => {
      const history = host.querySelector("#receivingHistory");
      history.insertAdjacentHTML("beforeend", receivings.length ? `<div class="table-wrap"><table><thead><tr><th>REFERENCE</th><th>SUPPLIER</th><th>ITEMS</th><th class="right">VALUE</th></tr></thead><tbody>${receivings.map((r) => `<tr><td>${esc(r.reference)}</td><td>${esc(r.supplier_name || "—")}</td><td>${r.line_count}</td><td class="right">${money(r.total_cents)}</td></tr>`).join("")}</tbody></table></div>` : emptyState("↙", "No deliveries yet", "Saved stock receipts will appear here."));
    }).catch((error) => notify(error.message, "error"));
  }).catch((error) => { host.innerHTML = emptyState("!", "Could not load products", esc(error.message)); });
}

async function customersPage() {
  const host = document.querySelector("#pageContent");
  const result = await api("/customers");
  customers = result.customers;
  host.innerHTML = `${pageHeader("Customers", "Keep customer details and account balances in one place.", `<button class="button primary" id="addCustomerBtn">＋ Add customer</button>`)}
    <section class="panel"><div class="panel-toolbar"><label class="search-box"><span>⌕</span><input id="customerSearch" placeholder="Search name, phone or account"></label><span class="toolbar-count">${customers.length} customers</span></div>
      ${customers.length ? `<div class="table-wrap"><table><thead><tr><th>CUSTOMER</th><th>PHONE</th><th>ACCOUNT</th><th>CREDIT LIMIT</th><th class="right">BALANCE</th></tr></thead><tbody id="customerRows">${customerRows(customers)}</tbody></table></div>` : emptyState("♙", "No customers yet", "Register a customer to keep their details and track account purchases.")}</section>
    <dialog id="customerDialog"><form id="customerForm"><div class="dialog-head"><div><div class="eyebrow">CUSTOMER BOOK</div><h2>Register a customer</h2></div><button type="button" class="dialog-close" data-close>×</button></div><div class="form-grid">
      ${field("Full name", "name", { required: true, placeholder: "Customer name" })}${field("Phone number", "phone", { required: true, type: "tel", placeholder: "e.g. 073 000 0000" })}${field("Email", "email", { type: "email", placeholder: "Optional" })}${field("Credit limit (R)", "creditLimit", { type: "number", min: "0", step: "0.01", value: "0.00" })}${field("Address", "address", { placeholder: "Optional" })}</div><div class="dialog-actions"><button type="button" class="button secondary" data-close>Cancel</button><button class="button primary">Save customer</button></div></form></dialog>`;
  host.querySelector("#customerSearch").addEventListener("input", async (event) => {
    const { customers: filtered } = await api(`/customers?search=${encodeURIComponent(event.target.value)}`);
    host.querySelector("#customerRows").innerHTML = customerRows(filtered);
    host.querySelector(".toolbar-count").textContent = `${filtered.length} customers`;
  });
  host.querySelector("#addCustomerBtn").addEventListener("click", () => host.querySelector("#customerDialog").showModal());
  host.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", () => host.querySelector("#customerDialog").close()));
  host.querySelector("#customerForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = formData(event.currentTarget);
    values.creditLimit = Number(values.creditLimit || 0);
    try {
      await api("/customers", { method: "POST", body: JSON.stringify(values) });
      notify("Customer registered.");
      host.querySelector("#customerDialog").close();
      customersPage();
    } catch (error) { notify(error.message, "error"); }
  });
}

function customerRows(items) {
  return items.map((customer) => `<tr><td><div class="table-product"><span class="avatar">${esc(initials(customer.name))}</span><span><b>${esc(customer.name)}</b><small>${esc(customer.email || "Customer")}</small></span></div></td><td>${esc(customer.phone)}</td><td class="muted-cell">${esc(customer.account_number)}</td><td>${money(customer.credit_limit_cents)}</td><td class="right amount ${customer.balance_cents > 0 ? "balance-due" : ""}">${money(customer.balance_cents)}</td></tr>`).join("");
}

async function creditPage() {
  const host = document.querySelector("#pageContent");
  let pendingPaymentKey = null;
  const { accounts } = await api("/credit");
  host.innerHTML = `${pageHeader("Customer credit book", "See balances, set due dates at checkout and record payments without overwriting history.", "")}
    <div class="credit-summary"><div><span>Outstanding credit</span><b>${money(accounts.reduce((sum, account) => sum + account.balance_cents, 0))}</b><small>Across ${accounts.filter((a) => a.balance_cents > 0).length} accounts</small></div><div class="credit-summary-icon">◷</div></div>
    <section class="panel"><div class="panel-heading"><div><h2>Customer accounts</h2><p>Payments and credit sales are added to the permanent ledger.</p></div><button class="button secondary" data-page="customers">Manage customers</button></div>
      ${accounts.length ? `<div class="table-wrap"><table><thead><tr><th>CUSTOMER</th><th>PHONE</th><th>ACCOUNT</th><th>LIMIT</th><th>STATUS</th><th class="right">BALANCE</th><th></th></tr></thead><tbody>${accounts.map((a) => `<tr><td><b>${esc(a.name)}</b></td><td>${esc(a.phone)}</td><td>${esc(a.account_number)}</td><td>${money(a.credit_limit_cents)}</td><td>${a.overdue_since ? `<span class="stock-pill out">Overdue</span>` : a.balance_cents > 0 ? `<span class="stock-pill low">Due</span>` : `<span class="stock-pill">Clear</span>`}</td><td class="right amount">${money(a.balance_cents)}</td><td>${a.balance_cents > 0 ? `<button class="button tiny secondary" data-pay-customer="${a.customer_id}" data-balance="${a.balance_cents}">Record payment</button>` : ""}</td></tr>`).join("")}</tbody></table></div>` : emptyState("◷", "No customer accounts", "Customer balances appear here when they use customer credit at checkout.")}</section>
    <dialog id="paymentDialog"><form id="creditPaymentForm"><div class="dialog-head"><div><div class="eyebrow">CUSTOMER PAYMENT</div><h2>Record a payment</h2></div><button type="button" class="dialog-close" data-close>×</button></div><input type="hidden" name="customerId"><p class="muted" id="paymentCustomerText"></p><div class="form-grid">${field("Amount (R)", "amount", { type: "number", min: "0.01", step: "0.01", required: true })}${selectField("Payment method", "method", [["cash","Cash"],["card","Card"],["eft","EFT"]])}</div><div class="dialog-actions"><button type="button" class="button secondary" data-close>Cancel</button><button class="button primary">Record payment</button></div></form></dialog>`;
  host.querySelectorAll("[data-pay-customer]").forEach((button) => button.addEventListener("click", () => {
    const account = accounts.find((a) => a.customer_id === Number(button.dataset.payCustomer));
    const form = host.querySelector("#creditPaymentForm");
    form.elements.customerId.value = account.customer_id;
    form.elements.amount.max = (account.balance_cents / 100).toFixed(2);
    host.querySelector("#paymentCustomerText").textContent = `${account.name} · outstanding ${money(account.balance_cents)}`;
    host.querySelector("#paymentDialog").showModal();
  }));
  host.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", () => host.querySelector("#paymentDialog").close()));
  host.querySelector("#creditPaymentForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = formData(event.currentTarget);
    const button = event.currentTarget.querySelector('button[type="submit"], .dialog-actions .button.primary');
    button.disabled = true;
    pendingPaymentKey ||= crypto.randomUUID();
    try {
      const result = await api(`/customers/${values.customerId}/payments`, { method: "POST", headers: { "Idempotency-Key": pendingPaymentKey }, body: JSON.stringify({ amount: Number(values.amount), method: values.method }) });
      const account = accounts.find((item) => item.customer_id === Number(values.customerId));
      printPaymentReceipt(account, Number(values.amount), values.method, result.reference, result.balance_cents);
      notify(`Payment ${result.reference} recorded. Remaining: ${money(result.balance_cents)}`);
      pendingPaymentKey = null;
      creditPage();
    } catch (error) { notify(error.message, "error"); button.disabled = false; }
  });
  host.querySelector("#creditPaymentForm").addEventListener("input", () => { pendingPaymentKey = null; });
  host.querySelector("#creditPaymentForm").addEventListener("change", () => { pendingPaymentKey = null; });
}

function printPaymentReceipt(customer, amount, method, reference, balance) {
  const popup = window.open("", "_blank", "width=420,height=700");
  if (!popup) return;
  popup.document.write(`<!doctype html><html><head><title>${esc(reference)} · BAFANA TUCKSHOP</title><style>body{font:14px Arial,sans-serif;max-width:360px;margin:24px auto;color:#202820}h1{font-size:20px}p{line-height:1.6;color:#555}.amount{font-size:19px;font-weight:bold;margin:20px 0}.thanks{text-align:center;margin-top:30px}</style></head><body><h1>BAFANA TUCKSHOP</h1><p>6700 Platinum Village, Gold Avenue<br>Freedom Park, Rustenburg, North West 0299<br>0738242500 / 0699546073<br>fishal143@gmail.com</p><hr><p>Account payment receipt: ${esc(reference)}<br>${dateFmt.format(new Date())}<br>Customer: ${esc(customer?.name || "Customer")}<br>Method: ${esc(method.toUpperCase())}</p><div class="amount">Received ${money(Math.round(amount * 100))}</div><p>Remaining account balance: ${money(balance)}</p><p class="thanks">Thank you.</p><script>window.print()<\/script></body></html>`);
  popup.document.close();
}

async function expensesPage() {
  const host = document.querySelector("#pageContent");
  const { expenses } = await api("/expenses");
  host.innerHTML = `${pageHeader("Expenses", "Keep operating costs visible for more useful business reporting.", `<button class="button primary" id="addExpenseBtn">＋ Record expense</button>`)}
    <section class="panel"><div class="panel-heading"><div><h2>Recent expenses</h2><p>Expenses recorded for your store</p></div><span class="tag">${expenses.length} ENTRIES</span></div>
      ${expenses.length ? `<div class="table-wrap"><table><thead><tr><th>REFERENCE</th><th>DESCRIPTION</th><th>CATEGORY</th><th>PAYMENT</th><th>DATE</th><th class="right">AMOUNT</th></tr></thead><tbody>${expenses.map((item) => `<tr><td>${esc(item.reference)}</td><td><b>${esc(item.description)}</b></td><td>${esc(item.category)}</td><td>${esc(item.payment_method.toUpperCase())}</td><td>${date(item.created_at)}</td><td class="right amount">${money(item.amount_cents)}</td></tr>`).join("")}</tbody></table></div>` : emptyState("↘", "No expenses recorded", "Record real store costs here. Expenses are never estimated or invented.")}</section>
    <dialog id="expenseDialog"><form id="expenseForm"><div class="dialog-head"><div><div class="eyebrow">STORE COSTS</div><h2>Record an expense</h2></div><button type="button" class="dialog-close" data-close>×</button></div><div class="form-grid">${field("Description", "description", { required: true, placeholder: "e.g. Electricity bill" })}${field("Category", "category", { required: true, placeholder: "Utilities, rent, transport…" })}${field("Amount (R)", "amount", { type: "number", required: true, min: "0.01", step: "0.01" })}${selectField("Payment method", "paymentMethod", [["cash","Cash"],["card","Card"],["eft","EFT"]])}</div><div class="dialog-actions"><button type="button" class="button secondary" data-close>Cancel</button><button class="button primary">Save expense</button></div></form></dialog>`;
  host.querySelector("#addExpenseBtn").addEventListener("click", () => host.querySelector("#expenseDialog").showModal());
  host.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", () => host.querySelector("#expenseDialog").close()));
  host.querySelector("#expenseForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = formData(event.currentTarget);
    values.amount = Number(values.amount);
    try {
      await api("/expenses", { method: "POST", body: JSON.stringify(values) });
      notify("Expense recorded.");
      expensesPage();
    } catch (error) { notify(error.message, "error"); }
  });
}

async function reportsPage() {
  const host = document.querySelector("#pageContent");
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Johannesburg" });
  const { rows } = await api(`/reports/sales?from=${today}&to=${today}`);
  host.innerHTML = `${pageHeader("Sales reports", "Daily sales and gross profit from completed, recorded transactions.", "")}
    <div class="report-filter panel"><label class="field"><span>From</span><input id="reportFrom" type="date" value="${today}"></label><label class="field"><span>To</span><input id="reportTo" type="date" value="${today}"></label><button class="button primary" id="runReport">Update report</button></div>
    <section class="panel" id="reportResult">${reportMarkup(rows)}</section>
    <p class="report-note">Gross profit is revenue minus the product costs recorded at time of sale. Operating expenses are shown separately under Expenses; no VAT is assumed.</p>`;
  host.querySelector("#runReport").addEventListener("click", async () => {
    try {
      const from = host.querySelector("#reportFrom").value;
      const to = host.querySelector("#reportTo").value;
      if (!from || !to || from > to) return notify("Choose a valid date range.", "error");
      const result = await api(`/reports/sales?from=${from}&to=${to}`);
      host.querySelector("#reportResult").innerHTML = reportMarkup(result.rows);
    } catch (error) { notify(error.message, "error"); }
  });
}

function reportMarkup(rows) {
  return rows.length ? `<div class="table-wrap"><table><thead><tr><th>DATE</th><th>TRANSACTIONS</th><th>REVENUE</th><th>PRODUCT COST</th><th class="right">GROSS PROFIT</th></tr></thead><tbody>${rows.map((row) => `<tr><td>${date(row.date)}</td><td>${row.transactions}</td><td>${money(row.revenue)}</td><td>${money(row.cost)}</td><td class="right amount">${money(row.gross_profit)}</td></tr>`).join("")}</tbody></table></div>` : emptyState("▥", "No sales in this period", "Choose another date range or record a sale.");
}

async function showApp() {
  shell();
  await navigate(activePage);
}

async function boot() {
  try {
    const result = await api("/session");
    if (result.authenticated) { session = result.user; await showApp(); }
    else if (result.setupRequired) setupView();
    else loginView();
  } catch (error) {
    app.innerHTML = `<main class="error-screen"><span class="brand-mark large">B</span><h1>We couldn’t connect to your store</h1><p>${esc(error.message)} Check that the application server is running, then refresh.</p></main>`;
  }
}
if (window.location.pathname === "/price-check") priceCheckView();
else boot();
