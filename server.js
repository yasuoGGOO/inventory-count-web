const http = require("http");
const { randomUUID } = require("node:crypto");
const https = require("https");
const net = require("net");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || 4194);
const HOST = process.env.HOST || "0.0.0.0";
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || ROOT;
fs.mkdirSync(DATA_DIR, { recursive: true });
const ERROR_LOG = path.join(DATA_DIR, "server.err.log");
const STATE_FILE = path.join(DATA_DIR, "inventory_state.json");
const d1Settings = [process.env.D1_ACCOUNT_ID, process.env.D1_DATABASE_ID, process.env.D1_API_TOKEN];
const useD1 = d1Settings.some(Boolean);
if (useD1 && !d1Settings.every(Boolean)) {
  throw new Error("D1_ACCOUNT_ID, D1_DATABASE_ID and D1_API_TOKEN are required together");
}
const SEED_STATE_FILE = path.join(ROOT, "inventory_state.json");
const DAILY_BACKUP_DIR = path.join(DATA_DIR, "daily_backups");
const PFX_FILE = path.join(ROOT, "certs", "inventory-local.pfx");
const PFX_PASSWORD = process.env.INVENTORY_HTTPS_PASSWORD || "inventory-local-dev";
const USE_LOCAL_HTTPS = process.env.USE_LOCAL_HTTPS === "1";
const APP_VERSION = "20260831-logout";

process.on("uncaughtException", (error) => {
  fs.appendFileSync(ERROR_LOG, `${new Date().toISOString()} ${error.stack || error}\n`);
});

process.on("unhandledRejection", (error) => {
  fs.appendFileSync(ERROR_LOG, `${new Date().toISOString()} ${error.stack || error}\n`);
});

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".cer": "application/pkix-cert"
};

const noIndexHeaders = {
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "interest-cohort=()"
};

const storeSettings = [
  { id: "asaka", name: "朝霞東口店", isAdmin: true },
  { id: "kumagaya", name: "熊谷南口店", isAdmin: false },
  { id: "urawa", name: "浦和道場店", isAdmin: false }
];

const loginUsers = {
  asaka: { password: "1122", storeId: "asaka", isAdmin: true },
  kumagaya: { password: "1122", storeId: "kumagaya", isAdmin: false },
  urawa: { password: "1122", storeId: "urawa", isAdmin: false }
};

function isPublicAsset(request) {
  const pathname = request.url.split("?")[0];
  return ["/app.css", "/app.js", "/sw.js", "/staff_qr.png", "/staff-qr.png", "/robots.txt"].includes(pathname);
}

const loginSessions = new Map();
const sessionLifetime = 12 * 60 * 60;

function getSessionToken(request) {
  return request.headers.cookie?.match(/(?:^|;\s*)inventory_session=([a-f0-9-]+)/)?.[1];
}

function getRequestUser(request) {
  const token = getSessionToken(request);
  const session = loginSessions.get(token);
  if (!session || session.expires <= Date.now()) {
    loginSessions.delete(token);
    return null;
  }
  const { id } = session;
  const user = loginUsers[id];
  const store = storeSettings.find((item) => item.id === user.storeId);
  return { id, storeId: user.storeId, storeName: store?.name || user.storeId, isAdmin: user.isAdmin };
}

function createStoreData() {
  return {
    products: null,
    productsUpdatedAt: null,
    deletedProductIds: [],
    counts: {},
    countUpdatedAt: {},
    countEvents: [],
    tabletop: {},
    tabletopUpdatedAt: {},
    inventoryArchives: [],
    productMasterArchives: [],
    savedAt: null
  };
}

function createInitialServerState() {
  return {
    products: [],
    productsUpdatedAt: null,
    stores: Object.fromEntries(storeSettings.map((store) => [store.id, createStoreData()]))
  };
}

function normalizeStoreData(value = {}) {
  return {
    products: Array.isArray(value.products) ? value.products : null,
    productsUpdatedAt: value.productsUpdatedAt ?? null,
    deletedProductIds: Array.isArray(value.deletedProductIds) ? value.deletedProductIds.map(String) : [],
    counts: value.counts && typeof value.counts === "object" ? value.counts : {},
    countUpdatedAt: value.countUpdatedAt && typeof value.countUpdatedAt === "object" ? value.countUpdatedAt : {},
    countEvents: Array.isArray(value.countEvents) ? value.countEvents : [],
    countPeriod: typeof value.countPeriod === "string" ? value.countPeriod : null,
    tabletop: value.tabletop && typeof value.tabletop === "object" ? value.tabletop : {},
    tabletopUpdatedAt: value.tabletopUpdatedAt && typeof value.tabletopUpdatedAt === "object" ? value.tabletopUpdatedAt : {},
    inventoryArchives: Array.isArray(value.inventoryArchives) ? value.inventoryArchives : [],
    productMasterArchives: Array.isArray(value.productMasterArchives) ? value.productMasterArchives : [],
    savedAt: value.savedAt ?? null
  };
}

function normalizeServerState(value = {}) {
  const next = createInitialServerState();
  next.products = Array.isArray(value.products) ? value.products : [];
  next.productsUpdatedAt = value.productsUpdatedAt ?? null;

  storeSettings.forEach((store) => {
    next.stores[store.id] = normalizeStoreData(value.stores?.[store.id]);
  });

  if (!value.stores && (value.counts || value.tabletop || value.savedAt)) {
    next.stores.asaka = normalizeStoreData(value);
  }

  return next;
}

async function queryD1(sql, params = []) {
  const [accountId, databaseId, token] = d1Settings;
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(12000)
    }
  );
  if (!response.ok) throw new Error(`D1 request failed: ${response.status}`);
  const payload = await response.json();
  const result = payload.result?.[0];
  if (!payload.success || !result?.success) throw new Error("D1 query failed");
  return result.results;
}

async function readState() {
  if (useD1) {
    const rows = await queryD1("SELECT payload FROM inventory_state WHERE id = 1");
    if (!rows?.[0]?.payload) throw new Error("Persistent inventory state has not been imported");
    return normalizeServerState(JSON.parse(rows[0].payload));
  }
  if (!fs.existsSync(STATE_FILE) && STATE_FILE !== SEED_STATE_FILE && fs.existsSync(SEED_STATE_FILE)) {
    fs.copyFileSync(SEED_STATE_FILE, STATE_FILE);
  }
  try {
    return normalizeServerState(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")));
  } catch {
    return createInitialServerState();
  }
}

async function writeState(state) {
  if (useD1) {
    await queryD1(
      "INSERT INTO inventory_state (id, payload) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload",
      [JSON.stringify(state)]
    );
    return;
  }
  const temp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(temp, STATE_FILE);
}

function getJstDateStamp(date = new Date()) {
  const jstOffsetMs = 9 * 60 * 60 * 1000;
  return new Date(date.getTime() + jstOffsetMs).toISOString().slice(0, 10);
}

function getDelayUntilNextJstFive(now = new Date()) {
  const jstOffsetMs = 9 * 60 * 60 * 1000;
  const jstNowMs = now.getTime() + jstOffsetMs;
  const jstNow = new Date(jstNowMs);
  let targetJstMs = Date.UTC(
    jstNow.getUTCFullYear(),
    jstNow.getUTCMonth(),
    jstNow.getUTCDate(),
    5,
    0,
    0,
    0
  );
  if (targetJstMs <= jstNowMs) {
    targetJstMs += 24 * 60 * 60 * 1000;
  }
  return targetJstMs - jstNowMs;
}

async function backupStateForToday() {
  fs.mkdirSync(DAILY_BACKUP_DIR, { recursive: true });
  const backupDate = getJstDateStamp();
  const backupPath = path.join(DAILY_BACKUP_DIR, `inventory_state_${backupDate}.json`);
  if (fs.existsSync(backupPath)) {
    return backupPath;
  }
  const state = await readState();
  fs.writeFileSync(backupPath, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx" });
  return backupPath;
}

function scheduleDailyStateBackup() {
  const delay = getDelayUntilNextJstFive();
  const timer = setTimeout(async () => {
    try {
      const backupPath = await backupStateForToday();
      console.log(`Daily inventory backup saved: ${backupPath}`);
    } catch (error) {
      fs.appendFileSync(ERROR_LOG, `${new Date().toISOString()} daily backup failed: ${error.stack || error}\n`);
    } finally {
      scheduleDailyStateBackup();
    }
  }, delay);
  timer.unref?.();
}

function timestamp(value) {
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? time : 0;
}

function getStoreProducts(serverState, storeId) {
  const storeProducts = serverState.stores?.[storeId]?.products;
  return Array.isArray(storeProducts) ? storeProducts : serverState.products;
}

function getStoreProductsUpdatedAt(serverState, storeId) {
  return serverState.stores?.[storeId]?.productsUpdatedAt || serverState.productsUpdatedAt;
}

function normalizeDeletedProductIds(ids) {
  return [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
}

function normalizeProduct(product) {
  if (!product || typeof product !== "object") return null;
  const id = String(product.id || "").trim();
  const name = String(product.name || "").trim();
  if (!id || !name) return null;
  return {
    ...product,
    id,
    name,
    category: String(product.category || "").trim(),
    unit: String(product.unit || "").trim(),
    price: Number(product.price || 0)
  };
}

function mergeProductMasters(existingProducts = [], incomingProducts = [], deletedProductIds = []) {
  const deletedIds = new Set(normalizeDeletedProductIds(deletedProductIds));
  const byId = new Map();
  const nameToId = new Map();

  existingProducts
    .map(normalizeProduct)
    .filter(Boolean)
    .forEach((product) => {
      if (deletedIds.has(product.id)) return;
      byId.set(product.id, product);
      nameToId.set(product.name, product.id);
    });

  incomingProducts
    .map(normalizeProduct)
    .filter(Boolean)
    .forEach((product) => {
      if (deletedIds.has(product.id)) return;
      const matchedId = byId.has(product.id) ? product.id : nameToId.get(product.name);
      if (matchedId) {
        const mergedProduct = { ...byId.get(matchedId), ...product, id: matchedId };
        byId.set(matchedId, mergedProduct);
        nameToId.set(mergedProduct.name, matchedId);
        return;
      }
      byId.set(product.id, product);
      nameToId.set(product.name, product.id);
    });

  return [...byId.values()];
}

function removeDeletedProductData(store, deletedProductIds = []) {
  normalizeDeletedProductIds(deletedProductIds).forEach((productId) => {
    delete store.counts[productId];
    delete store.countUpdatedAt[productId];
  });
  const deletedIds = new Set(normalizeDeletedProductIds(deletedProductIds));
  if (deletedIds.size) {
    store.countEvents = store.countEvents.filter((event) => !deletedIds.has(event.productId));
  }
}

function parseQuantityValue(value) {
  const quantity = Number(value);
  return Number.isFinite(quantity) ? quantity : null;
}

function normalizeCountEvent(event) {
  if (!event || typeof event !== "object") return null;
  const productId = String(event.productId || "");
  const delta = parseQuantityValue(event.delta);
  if (!productId || event.delta === null || event.delta === "" || delta === null) return null;
  return {
    id: String(event.id || `event-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
    productId,
    delta,
    createdAt: event.createdAt || new Date().toISOString(),
    clientId: event.clientId ? String(event.clientId) : "",
    note: event.note ? String(event.note) : ""
  };
}

function applyCountEvent(store, event) {
  const current = parseQuantityValue(store.counts[event.productId]);
  const nextQuantity = (current ?? 0) + event.delta;
  if (nextQuantity < 0) {
    delete store.counts[event.productId];
  } else {
    store.counts[event.productId] = Math.round(nextQuantity * 1000000) / 1000000;
  }
  store.countUpdatedAt[event.productId] = event.createdAt;
}

function mergeCountEvents(store, events) {
  if (!Array.isArray(events) || !events.length) return false;
  const knownIds = new Set(store.countEvents.map((event) => event.id).filter(Boolean));
  let changed = false;

  events.forEach((rawEvent) => {
    const event = normalizeCountEvent(rawEvent);
    if (!event || knownIds.has(event.id)) return;
    knownIds.add(event.id);
    store.countEvents.push(event);
    applyCountEvent(store, event);
    changed = true;
  });

  if (changed) {
    store.countEvents = store.countEvents
      .sort((left, right) => timestamp(left.createdAt) - timestamp(right.createdAt))
      .slice(-5000);
  }
  return changed;
}

function buildProductMasterArchive(store, products, reason) {
  const archivedAt = new Date().toISOString();
  return {
    id: `master-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    storeId: store.id,
    storeName: store.name,
    archivedAt,
    reason,
    productCount: products.length,
    products: products.map((product) => ({ ...product }))
  };
}

function archiveStoreProducts(storeData, store, products, reason) {
  if (!Array.isArray(products) || !products.length) return;
  storeData.productMasterArchives = [
    buildProductMasterArchive(store, products, reason),
    ...storeData.productMasterArchives
  ].slice(0, 20);
}

function summarizeStore(storeData, products) {
  const archive = [...storeData.inventoryArchives]
    .sort((left, right) => timestamp(right.closedAt) - timestamp(left.closedAt))
    .find((entry) => Array.isArray(entry.targetProductIds) ||
      Array.isArray(entry.rows) && entry.rows.some((row) => Number.isFinite(row?.quantity)));
  const readQuantity = (id) => {
    const quantity = storeData.counts?.[id];
    return quantity === "" || quantity == null ? null : parseQuantityValue(quantity);
  };
  if (archive) {
    const ids = new Set(archive.targetProductIds ?? archive.rows
      .filter((row) => Number.isFinite(row?.quantity))
      .map((row) => row.productId));
    products = products.filter((product) => ids.has(product.id) || readQuantity(product.id) !== null);
  }
  const rows = products.map((product) => {
    const quantity = readQuantity(product.id);
    return {
      quantity: Number.isFinite(quantity) ? quantity : null,
      amount: Number.isFinite(quantity) ? quantity * Number(product.price || 0) : 0
    };
  });
  const counted = rows.filter((row) => row.quantity !== null).length;
  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  const alcoholTotal = products.reduce((sum, product) => {
    const quantity = readQuantity(product.id);
    return product.category === "酒類" && Number.isFinite(quantity)
      ? sum + quantity * Number(product.price || 0)
      : sum;
  }, 0);
  const updatedValues = [storeData.savedAt, ...Object.values(storeData.countUpdatedAt || {})].filter(Boolean);
  const latest = updatedValues.map(timestamp).filter(Boolean).sort((a, b) => b - a)[0];

  return {
    rate: products.length ? Math.round((counted / products.length) * 100) : 0,
    total,
    foodTotal: total - alcoholTotal,
    alcoholTotal,
    missing: products.length - counted,
    updatedAt: latest ? new Date(latest).toISOString() : null
  };
}

function buildInventoryArchive(storeData, products, user) {
  const closedAt = new Date().toISOString();
  const rows = products.map((product) => {
    const rawQuantity = storeData.counts?.[product.id];
    const quantity = rawQuantity === "" || rawQuantity === null || rawQuantity === undefined ? null : Number(rawQuantity);
    const hasQuantity = Number.isFinite(quantity);
    const price = Number(product.price || 0);
    return {
      productId: product.id,
      name: product.name,
      category: product.category || "",
      unit: product.unit || "",
      quantity: hasQuantity ? quantity : null,
      price,
      amount: hasQuantity ? quantity * price : 0,
      updatedAt: storeData.countUpdatedAt?.[product.id] || ""
    };
  });
  const counted = rows.filter((row) => row.quantity !== null).length;
  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  const alcoholTotal = rows
    .filter((row) => row.category === "酒類")
    .reduce((sum, row) => sum + row.amount, 0);

  return {
    id: `archive-${Date.now()}`,
    storeId: user.storeId,
    storeName: user.storeName,
    closedAt,
    month: closedAt.slice(0, 7),
    total,
    foodTotal: total - alcoholTotal,
    alcoholTotal,
    counted,
    missing: rows.length - counted,
    productCount: rows.length,
    rows
  };
}

function buildClientState(serverState, user) {
  const storeData = normalizeStoreData(serverState.stores[user.storeId]);
  const progressEntries = user.isAdmin
    ? storeSettings.map((store) => [
        store.id,
        summarizeStore(normalizeStoreData(serverState.stores[store.id]), getStoreProducts(serverState, store.id))
      ])
    : [[user.storeId, summarizeStore(storeData, getStoreProducts(serverState, user.storeId))]];

  return {
    products: getStoreProducts(serverState, user.storeId),
    productsUpdatedAt: getStoreProductsUpdatedAt(serverState, user.storeId),
    ...storeData,
    deletedProductIds: storeData.deletedProductIds,
    countEvents: storeData.countEvents,
    products: getStoreProducts(serverState, user.storeId),
    productsUpdatedAt: getStoreProductsUpdatedAt(serverState, user.storeId),
    currentStoreId: user.storeId,
    currentStoreName: user.storeName,
    isAdmin: user.isAdmin,
    inventoryArchives: storeData.inventoryArchives,
    productMasterArchives: storeData.productMasterArchives?.map((archive) => ({
      id: archive.id,
      storeId: archive.storeId,
      storeName: archive.storeName,
      archivedAt: archive.archivedAt,
      reason: archive.reason,
      productCount: archive.productCount
    })) || [],
    storeProgress: Object.fromEntries(progressEntries)
  };
}

function csvEscape(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function buildInventoryCsv(serverState, user, scope) {
  if (scope === "all" && !user.isAdmin) {
    return null;
  }

  const targetStores = scope === "all" && user.isAdmin
    ? storeSettings
    : storeSettings.filter((store) => store.id === user.storeId);
  const headers = ["店舗ID", "店舗名", "商品ID", "商品名", "分類", "単位", "数量", "単価", "棚卸額", "入力状況", "最終更新日時"];
  const rows = [headers];

  targetStores.forEach((store) => {
    const storeData = normalizeStoreData(serverState.stores[store.id]);
    getStoreProducts(serverState, store.id).forEach((product) => {
      const rawQuantity = storeData.counts?.[product.id];
      const quantity = rawQuantity === "" || rawQuantity === null || rawQuantity === undefined ? null : Number(rawQuantity);
      const hasQuantity = Number.isFinite(quantity);
      const price = Number(product.price || 0);
      rows.push([
        store.id,
        store.name,
        product.id,
        product.name,
        product.category || "",
        product.unit || "",
        hasQuantity ? quantity : "",
        price,
        hasQuantity ? quantity * price : "",
        hasQuantity ? "入力済み" : "未入力",
        storeData.countUpdatedAt?.[product.id] || storeData.savedAt || ""
      ]);
    });
  });

  return `\uFEFF${rows.map((row) => row.map(csvEscape).join(",")).join("\r\n")}\r\n`;
}

function parseAmount(value) {
  const amount = Number(String(value ?? "").replace(/,/g, "").trim());
  return Number.isFinite(amount) ? amount : 0;
}

function getTabletopProducts(products) {
  return products.filter((product) => product.category === "卓上" && product.name !== "フライオイル");
}

function getFryOilProduct(products) {
  return products.find((product) => product.name === "フライオイル")
    ?? { id: "tabletop-fry-oil", name: "フライオイル", category: "フライオイル" };
}

function getTabletopEntry(storeData, itemId) {
  return storeData.tabletop?.[itemId] ?? { last: "", purchase: "", current: "" };
}

function getTabletopUpdatedAt(storeData, itemId) {
  const values = ["last", "purchase", "current"]
    .map((field) => storeData.tabletopUpdatedAt?.[`${itemId}.${field}`])
    .filter(Boolean);
  const latest = values.map(timestamp).filter(Boolean).sort((a, b) => b - a)[0];
  return latest ? new Date(latest).toISOString() : "";
}

function appendTabletopCsvRow(rows, store, storeData, product, section) {
  const entry = getTabletopEntry(storeData, product.id);
  const last = parseAmount(entry.last);
  const purchase = parseAmount(entry.purchase);
  const current = parseAmount(entry.current);
  rows.push([
    store.id,
    store.name,
    section,
    product.id,
    product.name,
    product.category || "",
    last,
    purchase,
    current,
    last + purchase - current,
    getTabletopUpdatedAt(storeData, product.id)
  ]);
}

function buildTabletopCsv(serverState, user, scope) {
  if (scope === "all" && !user.isAdmin) {
    return null;
  }

  const targetStores = scope === "all" && user.isAdmin
    ? storeSettings
    : storeSettings.filter((store) => store.id === user.storeId);
  const headers = ["店舗ID", "店舗名", "区分", "商品ID", "商品名", "分類", "先月棚卸高", "仕入れ額", "今月棚卸高", "原価", "最終更新日時"];
  const rows = [headers];

  targetStores.forEach((store) => {
    const storeData = normalizeStoreData(serverState.stores[store.id]);
    const products = getStoreProducts(serverState, store.id);
    let tabletopTotal = 0;

    getTabletopProducts(products).forEach((product) => {
      const entry = getTabletopEntry(storeData, product.id);
      tabletopTotal += parseAmount(entry.last) + parseAmount(entry.purchase) - parseAmount(entry.current);
      appendTabletopCsvRow(rows, store, storeData, product, "卓上");
    });

    rows.push([store.id, store.name, "卓上合計", "", "卓上原価合計", "", "", "", "", tabletopTotal, storeData.savedAt || ""]);
    appendTabletopCsvRow(rows, store, storeData, getFryOilProduct(products), "フライオイル");
  });

  return `\uFEFF${rows.map((row) => row.map(csvEscape).join(",")).join("\r\n")}\r\n`;
}

function buildMonthlyArchiveCsv(serverState, user, scope) {
  if (scope === "all" && !user.isAdmin) {
    return null;
  }

  const targetStores = scope === "all" && user.isAdmin
    ? storeSettings
    : storeSettings.filter((store) => store.id === user.storeId);
  const headers = ["店舗ID", "店舗名", "対象月", "締め日時", "棚卸額", "食品棚卸額", "酒類棚卸額", "入力済み件数", "未入力件数", "商品数"];
  const rows = [headers];

  targetStores.forEach((store) => {
    const storeData = normalizeStoreData(serverState.stores[store.id]);
    storeData.inventoryArchives
      .slice()
      .sort((left, right) => timestamp(right.closedAt) - timestamp(left.closedAt))
      .slice(0, 12)
      .forEach((archive) => {
        rows.push([
          store.id,
          store.name,
          archive.month || "",
          archive.closedAt || "",
          archive.total || 0,
          archive.foodTotal || 0,
          archive.alcoholTotal || 0,
          archive.counted || 0,
          archive.missing || 0,
          archive.productCount || 0
        ]);
      });
  });

  return `\uFEFF${rows.map((row) => row.map(csvEscape).join(",")).join("\r\n")}\r\n`;
}

function mergeState(current, incoming, user) {
  const next = normalizeServerState(current);
  const store = normalizeStoreData(next.stores[user.storeId]);

  if (incoming.currentStoreId && incoming.currentStoreId !== user.storeId) {
    return next;
  }

  if (timestamp(incoming.productsUpdatedAt) > timestamp(store.productsUpdatedAt) && Array.isArray(incoming.products)) {
    archiveStoreProducts(store, { id: user.storeId, name: user.storeName }, getStoreProducts(next, user.storeId), "before-store-master-update");
    store.deletedProductIds = normalizeDeletedProductIds([
      ...store.deletedProductIds,
      ...(incoming.deletedProductIds || [])
    ]);
    store.products = mergeProductMasters(getStoreProducts(next, user.storeId), incoming.products, store.deletedProductIds);
    removeDeletedProductData(store, store.deletedProductIds);
    store.productsUpdatedAt = incoming.productsUpdatedAt;
  } else if (!next.products.length && Array.isArray(incoming.products)) {
    next.products = mergeProductMasters(next.products, incoming.products, incoming.deletedProductIds || []);
    next.productsUpdatedAt = incoming.productsUpdatedAt || incoming.savedAt || new Date().toISOString();
  }

  const hasCountEvents = Array.isArray(incoming.countEvents) && incoming.countEvents.length > 0;
  if (hasCountEvents) {
    mergeCountEvents(store, incoming.countEvents);
  } else {
    Object.entries(incoming.countUpdatedAt || {}).forEach(([productId, updatedAt]) => {
      if (timestamp(updatedAt) <= timestamp(store.countUpdatedAt[productId])) return;
      if (Object.prototype.hasOwnProperty.call(incoming.counts || {}, productId)) {
        store.counts[productId] = incoming.counts[productId];
      } else {
        delete store.counts[productId];
      }
      store.countUpdatedAt[productId] = updatedAt;
    });
  }

  Object.entries(incoming.tabletop || {}).forEach(([itemId, entry]) => {
    const mergedEntry = { ...(store.tabletop[itemId] || {}) };
    ["last", "purchase", "current"].forEach((field) => {
      const key = `${itemId}.${field}`;
      const updatedAt = incoming.tabletopUpdatedAt?.[key];
      if (timestamp(updatedAt) <= timestamp(store.tabletopUpdatedAt[key])) return;
      mergedEntry[field] = entry?.[field] ?? "";
      store.tabletopUpdatedAt[key] = updatedAt;
    });
    store.tabletop[itemId] = mergedEntry;
  });

  if (timestamp(incoming.savedAt) > timestamp(store.savedAt)) {
    store.savedAt = incoming.savedAt;
  }

  if (Array.isArray(incoming.inventoryArchives)) {
    const archiveMap = new Map(store.inventoryArchives.map((archive) => [archive.id || archive.closedAt, archive]));
    incoming.inventoryArchives.forEach((archive) => {
      if (!archive || typeof archive !== "object") return;
      archiveMap.set(archive.id || archive.closedAt || `archive-${archiveMap.size}`, archive);
    });
    store.inventoryArchives = [...archiveMap.values()]
      .sort((left, right) => timestamp(right.closedAt) - timestamp(left.closedAt))
      .slice(0, 36);
  }

  next.stores[user.storeId] = store;
  return next;
}

function closeMonthlyInventory(current, user) {
  const next = normalizeServerState(current);
  const store = normalizeStoreData(next.stores[user.storeId]);
  const archive = buildInventoryArchive(store, getStoreProducts(next, user.storeId), user);
  const previous = store.inventoryArchives.find((entry) =>
    Array.isArray(entry.targetProductIds) ||
    Array.isArray(entry.rows) && entry.rows.some((row) => Number.isFinite(row?.quantity))
  );
  const previousIds = new Set(previous?.targetProductIds ?? previous?.rows
    ?.filter((row) => Number.isFinite(row?.quantity)).map((row) => row.productId));
  const deleted = new Set(store.deletedProductIds);
  archive.targetProductIds = archive.rows
    .filter((row) => !deleted.has(row.productId) && (previousIds.has(row.productId) || row.quantity !== null))
    .map((row) => row.productId);
  store.inventoryArchives = [archive, ...store.inventoryArchives].slice(0, 36);
  store.counts = {};
  store.countUpdatedAt = {};
  store.countEvents = [];
  store.countPeriod = randomUUID();
  store.savedAt = archive.closedAt;
  next.stores[user.storeId] = store;
  return next;
}

function publishAsakaMaster(current, user) {
  if (!user.isAdmin || user.storeId !== "asaka") {
    return null;
  }

  const next = normalizeServerState(current);
  const sourceProducts = getStoreProducts(next, "asaka").map((product) => ({ ...product }));
  const updatedAt = new Date().toISOString();

  storeSettings.forEach((store) => {
    const storeData = normalizeStoreData(next.stores[store.id]);
    archiveStoreProducts(storeData, store, getStoreProducts(next, store.id), "before-asaka-master-publish");
    storeData.products = mergeProductMasters(
      getStoreProducts(next, store.id),
      sourceProducts.map((product) => ({ ...product })),
      storeData.deletedProductIds
    );
    storeData.productsUpdatedAt = updatedAt;
    next.stores[store.id] = storeData;
  });

  next.products = sourceProducts.map((product) => ({ ...product }));
  next.productsUpdatedAt = updatedAt;
  return next;
}

function deleteMonthlyArchive(current, user, archiveId) {
  const next = normalizeServerState(current);
  const store = normalizeStoreData(next.stores[user.storeId]);
  store.inventoryArchives = store.inventoryArchives.filter((archive) => archive.id !== archiveId);
  next.stores[user.storeId] = store;
  return next;
}

function saveMonthlyArchive(current, user, payload) {
  const next = normalizeServerState(current);
  const store = normalizeStoreData(next.stores[user.storeId]);
  const foodTotal = parseAmount(payload.foodTotal);
  const alcoholTotal = parseAmount(payload.alcoholTotal);
  const total = foodTotal + alcoholTotal;
  const now = new Date().toISOString();
  const id = String(payload.id || `manual-${Date.now()}`);
  const existing = store.inventoryArchives.find((item) => item.id === id);
  const archive = {
    ...(existing || {}),
    id,
    storeId: user.storeId,
    storeName: user.storeName,
    closedAt: payload.closedAt || existing?.closedAt || now,
    month: String(payload.month || existing?.month || now.slice(0, 7)),
    total,
    foodTotal,
    alcoholTotal,
    counted: payload.counted === undefined ? Number(existing?.counted || 0) : Number(payload.counted || 0),
    missing: payload.missing === undefined ? Number(existing?.missing || 0) : Number(payload.missing || 0),
    productCount: payload.productCount === undefined ? Number(existing?.productCount || 0) : Number(payload.productCount || 0),
    manual: true,
    rows: Array.isArray(payload.rows) ? payload.rows : existing?.rows || []
  };

  store.inventoryArchives = [
    archive,
    ...store.inventoryArchives.filter((item) => item.id !== id)
  ]
    .sort((left, right) => timestamp(right.closedAt) - timestamp(left.closedAt))
    .slice(0, 36);
  next.stores[user.storeId] = store;
  return next;
}

function restoreProductsFromLatestInventoryArchive(current, user) {
  const next = normalizeServerState(current);
  const store = normalizeStoreData(next.stores[user.storeId]);
  const latestArchive = store.inventoryArchives
    .filter((archive) => Array.isArray(archive.rows) && archive.rows.some((row) => row.quantity !== null && row.quantity !== undefined))
    .sort((left, right) => timestamp(right.closedAt) - timestamp(left.closedAt))[0];

  if (!latestArchive) {
    return { state: next, restoredCount: 0 };
  }

  const restoreProducts = latestArchive.rows
    .filter((row) => row.quantity !== null && row.quantity !== undefined)
    .map((row) => normalizeProduct({
      id: row.productId,
      name: row.name,
      category: row.category,
      unit: row.unit,
      price: row.price
    }))
    .filter(Boolean);

  const beforeIds = new Set(getStoreProducts(next, user.storeId).map((product) => product.id));
  archiveStoreProducts(store, { id: user.storeId, name: user.storeName }, getStoreProducts(next, user.storeId), "before-restore-from-inventory-archive");
  const existing = getStoreProducts(next, user.storeId);
  const existingNames = new Set(existing.map((product) => product.name));
  store.products = mergeProductMasters(existing, restoreProducts.filter((product) =>
    !beforeIds.has(product.id) && !existingNames.has(product.name)
  ), store.deletedProductIds);
  store.productsUpdatedAt = new Date().toISOString();
  next.stores[user.storeId] = store;

  const restoredCount = store.products.filter((product) => !beforeIds.has(product.id)).length;
  return { state: next, restoredCount };
}

function readRequestBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 12_000_000) {
        request.destroy();
        reject(new Error("Request body too large"));
      }
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

async function handleApi(request, response, user) {
  const url = new URL(request.url, `https://${request.headers.host}`);
  const apiPath = url.pathname;

  if (apiPath === "/api/backup/latest") {
    if (!useD1 || !["GET", "POST"].includes(request.method)) {
      response.writeHead(useD1 ? 405 : 404, noIndexHeaders);
      response.end();
      return;
    }
    if (request.method === "POST") {
      const state = buildClientState(await readState(), user);
      const capturedAt = new Date().toISOString();
      await queryD1(
        "INSERT INTO inventory_backups (store_id, payload, captured_at) VALUES (?, ?, ?) ON CONFLICT(store_id) DO UPDATE SET payload = excluded.payload, captured_at = excluded.captured_at",
        [user.storeId, JSON.stringify(state), capturedAt]
      );
      response.writeHead(204, noIndexHeaders);
      response.end();
      return;
    }
    const [backup] = await queryD1(
      "SELECT payload, captured_at FROM inventory_backups WHERE store_id = ?",
      [user.storeId]
    );
    if (!backup) {
      response.writeHead(404, { ...noIndexHeaders, "Cache-Control": "no-store" });
      response.end();
      return;
    }
    response.writeHead(200, {
      ...noIndexHeaders, "Content-Type": "application/json", "Cache-Control": "no-store"
    });
    response.end(JSON.stringify({
      capturedAt: backup.captured_at, stores: { [user.storeId]: JSON.parse(backup.payload) }
    }));
    return;
  }

  if (apiPath === "/api/backup/restore" && request.method === "POST") {
    const backup = JSON.parse(await readRequestBody(request));
    const data = backup?.stores?.[user.storeId];
    if (data?.currentStoreId !== user.storeId || !Array.isArray(data.products) ||
        !Array.isArray(data.inventoryArchives) || !data.counts ||
        typeof data.counts !== "object" || Array.isArray(data.counts) ||
        !data.products.every((item) => item && typeof item.id === "string" && typeof item.name === "string")) {
      response.writeHead(400, { ...noIndexHeaders, "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Invalid store backup" }));
      return;
    }
    const current = await readState();
    const now = new Date().toISOString();
    current.stores[user.storeId] = normalizeStoreData({ ...data, countPeriod: randomUUID(), productsUpdatedAt: now, savedAt: now });
    await writeState(current);
    response.writeHead(200, {
      ...noIndexHeaders, "Content-Type": "application/json", "Cache-Control": "no-store"
    });
    response.end(JSON.stringify({ state: buildClientState(current, user) }));
    return;
  }

  if (apiPath === "/api/monthly-close") {
    if (request.method !== "POST") {
      response.writeHead(405, { ...noIndexHeaders, "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    const closed = closeMonthlyInventory(await readState(), user);
    await writeState(closed);
    response.writeHead(200, {
      ...noIndexHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    });
    response.end(JSON.stringify({ state: buildClientState(closed, user) }));
    return;
  }

  if (apiPath === "/api/master/publish") {
    if (request.method !== "POST") {
      response.writeHead(405, { ...noIndexHeaders, "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    const published = publishAsakaMaster(await readState(), user);
    if (!published) {
      response.writeHead(403, { ...noIndexHeaders, "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }

    await writeState(published);
    response.writeHead(200, {
      ...noIndexHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    });
    response.end(JSON.stringify({ state: buildClientState(published, user) }));
    return;
  }

  if (apiPath === "/api/monthly-archive/delete") {
    if (request.method !== "POST") {
      response.writeHead(405, { ...noIndexHeaders, "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    const body = await readRequestBody(request);
    const payload = JSON.parse(body || "{}");
    const deleted = deleteMonthlyArchive(await readState(), user, String(payload.id || ""));
    await writeState(deleted);
    response.writeHead(200, {
      ...noIndexHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    });
    response.end(JSON.stringify({ state: buildClientState(deleted, user) }));
    return;
  }

  if (apiPath === "/api/monthly-archive/save") {
    if (request.method !== "POST") {
      response.writeHead(405, { ...noIndexHeaders, "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    const body = await readRequestBody(request);
    const payload = JSON.parse(body || "{}");
    const saved = saveMonthlyArchive(await readState(), user, payload);
    await writeState(saved);
    response.writeHead(200, {
      ...noIndexHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    });
    response.end(JSON.stringify({ state: buildClientState(saved, user) }));
    return;
  }

  if (apiPath === "/api/monthly-archive/restore-products") {
    if (request.method !== "POST") {
      response.writeHead(405, { ...noIndexHeaders, "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    const restored = restoreProductsFromLatestInventoryArchive(await readState(), user);
    await writeState(restored.state);
    response.writeHead(200, {
      ...noIndexHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    });
    response.end(JSON.stringify({
      state: buildClientState(restored.state, user),
      restoredCount: restored.restoredCount
    }));
    return;
  }

  if (apiPath === "/api/export.csv") {
    if (request.method !== "GET") {
      response.writeHead(405, { ...noIndexHeaders, "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    const scope = url.searchParams.get("scope") === "all" ? "all" : "store";
    const requestedType = url.searchParams.get("type");
    const type = ["tabletop", "monthly"].includes(requestedType) ? requestedType : "summary";
    const currentState = await readState();
    const csv = type === "tabletop"
      ? buildTabletopCsv(currentState, user, scope)
      : type === "monthly"
        ? buildMonthlyArchiveCsv(currentState, user, scope)
        : buildInventoryCsv(currentState, user, scope);
    if (!csv) {
      response.writeHead(403, { ...noIndexHeaders, "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }

    const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    response.writeHead(200, {
      ...noIndexHeaders,
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="inventory-${type}-${scope}-${date}.csv"`,
      "Cache-Control": "no-store"
    });
    response.end(csv);
    return;
  }

  if (apiPath !== "/api/state") {
    response.writeHead(404, { ...noIndexHeaders, "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "Not found" }));
    return;
  }

  if (request.method === "GET") {
    const state = buildClientState(await readState(), user);
    response.writeHead(200, {
      ...noIndexHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    });
    response.end(JSON.stringify({ state }));
    return;
  }

  if (request.method === "PUT") {
    const body = await readRequestBody(request);
    const payload = JSON.parse(body || "{}");
    const current = await readState();
    const currentStore = buildClientState(current, user);
    if ((payload.state?.countPeriod ?? null) !== currentStore.countPeriod) {
      response.writeHead(409, { ...noIndexHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ error: "count_period_changed", state: currentStore }));
      return;
    }
    const merged = mergeState(current, payload.state || {}, user);
    await writeState(merged);
    response.writeHead(200, {
      ...noIndexHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    });
    response.end(JSON.stringify({ state: buildClientState(merged, user) }));
    return;
  }

  response.writeHead(405, { ...noIndexHeaders, "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify({ error: "Method not allowed" }));
}

function loginDestination(value) {
  return ["/staff.html", "/manager.html", "/admin.html"].includes(value) ? value : "/staff.html";
}

function sessionCookie(request, token, age) {
  const secure = USE_LOCAL_HTTPS || request.headers["x-forwarded-proto"] === "https";
  return `inventory_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`;
}

function redirect(response, location, headers = {}) {
  response.writeHead(303, { ...noIndexHeaders, ...headers, Location: location, "Cache-Control": "no-store" });
  response.end();
}

function showLogin(response, next, failed = false) {
  response.writeHead(failed ? 401 : 200, {
    ...noIndexHeaders,
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(`<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex,nofollow,noarchive">
    <title>棚卸カウント表 | ログイン</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: system-ui, sans-serif; background: #f5f6f2; color: #1f2933; }
      main { box-sizing: border-box; width: min(92vw, 420px); padding: 28px; border: 1px solid #d8ddd2; border-radius: 8px; background: #fff; }
      h1 { margin: 0 0 10px; font-size: 24px; }
      p { margin: 0 0 18px; color: #667085; line-height: 1.7; }
      form, label { display: grid; gap: 8px; }
      form { gap: 16px; }
      input, button { min-height: 44px; box-sizing: border-box; padding: 8px 12px; font: inherit; border-radius: 8px; border: 1px solid #d8ddd2; }
      button { background: #0f766e; color: #fff; font-weight: 700; cursor: pointer; }
    </style>
  </head>
  <body>
    <main>
      <h1>棚卸カウント表</h1>
      ${failed ? '<p role="alert">店舗IDまたはパスワードが違います。</p>' : ""}
      <form method="post" action="/login">
        <input type="hidden" name="next" value="${next}">
        <label>店舗ID<input name="id" autocomplete="username" required></label>
        <label>パスワード<input name="password" type="password" autocomplete="current-password" required></label>
        <button type="submit">ログイン</button>
      </form>
    </main>
  </body>
</html>`);
}

function getPublicOrigin(request) {
  const proto = request.headers["x-forwarded-proto"] || (USE_LOCAL_HTTPS ? "https" : "http");
  return `${proto}://${request.headers.host}`;
}

async function serveStaffQr(request, response) {
  const staffUrl = `${getPublicOrigin(request)}/staff.html?v=${APP_VERSION}`;

  try {
    const QRCode = require("qrcode");
    const png = await QRCode.toBuffer(staffUrl, {
      errorCorrectionLevel: "H",
      margin: 4,
      width: 244,
      color: {
        dark: "#000000",
        light: "#ffffff"
      },
      type: "png"
    });
    response.writeHead(200, {
      ...noIndexHeaders,
      "Content-Type": "image/png",
      "Cache-Control": "no-store"
    });
    response.end(png);
    return;
  } catch {
    const fallbackPath = path.join(ROOT, "staff_qr.png");
    response.writeHead(200, {
      ...noIndexHeaders,
      "Content-Type": "image/png",
      "Cache-Control": "no-store"
    });
    response.end(fs.readFileSync(fallbackPath));
  }
}

function serveFile(request, response) {
  const url = new URL(request.url, `https://${request.headers.host}`);
  if (url.pathname === "/s") {
    response.writeHead(302, {
      ...noIndexHeaders,
      "Location": `/staff.html?v=${APP_VERSION}`,
      "Cache-Control": "no-store"
    });
    response.end();
    return;
  }
  if (url.pathname === "/staff-qr.png") {
    serveStaffQr(request, response);
    return;
  }
  const requestedPath = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
  const filePath = path.normalize(path.join(ROOT, requestedPath));

  if (!filePath.startsWith(ROOT)) {
    response.writeHead(403, noIndexHeaders);
    response.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      response.writeHead(404, { ...noIndexHeaders, "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }

    if (requestedPath === "/app.js") {
      data = Buffer.from(patchClientScriptForStoreMasters(data.toString("utf8")), "utf8");
    }

    response.writeHead(200, {
      ...noIndexHeaders,
      "Content-Type": mimeTypes[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-store"
    });
    response.end(data);
  });
}

function patchClientScriptForStoreMasters(source) {
  return source
    .replaceAll("20260531-render-ready", APP_VERSION)
    .replace(
      'can: ["全店舗閲覧", "全店舗CSV出力", "商品マスター管理"],',
      'can: ["全店舗閲覧", "全店舗CSV出力", "自店舗商品マスター管理"],'
    )
    .replaceAll(
      'can: ["自店舗棚卸入力", "自店舗履歴閲覧", "自店舗CSV出力"],',
      'can: ["自店舗棚卸入力", "自店舗履歴閲覧", "自店舗CSV出力", "自店舗商品マスター管理"],'
    )
    .replaceAll(
      'cannot: ["他店舗閲覧", "全店舗閲覧", "全店舗CSV", "商品マスター管理"]',
      'cannot: ["他店舗閲覧", "全店舗閲覧", "全店舗CSV"]'
    )
    .replace(
      `function switchScreen(screen) {
  if (!state.isAdmin && screen === "master") {
    screen = "count";
  }
  elements.tabs.forEach((tab) => tab.classList.toggle("is-active", tab.dataset.screen === screen));
  elements.screens.forEach((section) => section.classList.toggle("is-active", section.id === \`screen-\${screen}\`));
}`,
      `function switchScreen(screen) {
  elements.tabs.forEach((tab) => tab.classList.toggle("is-active", tab.dataset.screen === screen));
  elements.screens.forEach((section) => section.classList.toggle("is-active", section.id === \`screen-\${screen}\`));
}`
    )
    .replace(
      `function applyStorePermissions() {
  elements.tabs.forEach((tab) => {
    if (tab.dataset.screen === "master") {
      tab.hidden = !state.isAdmin;
    }
  });
  if (elements.exportAllCsvButton) {
    elements.exportAllCsvButton.hidden = !state.isAdmin;
  }
  const activeMaster = document.querySelector("#screen-master")?.classList.contains("is-active");
  if (!state.isAdmin && activeMaster) switchScreen("count");
}`,
      `function applyStorePermissions() {
  if (elements.exportAllCsvButton) {
    elements.exportAllCsvButton.hidden = !state.isAdmin;
  }
}`
    );
}

let pendingMutation = Promise.resolve();

async function handleRequest(request, response) {
  const url = new URL(request.url, `https://${request.headers.host}`);
  try {
  if (url.pathname === "/login") {
    if (request.method !== "POST") {
      showLogin(response, loginDestination(url.searchParams.get("next")));
      return;
    }
    const form = new URLSearchParams(await readRequestBody(request));
    const id = (form.get("id") || "").trim().toLowerCase();
    const next = loginDestination(form.get("next"));
    if (!Object.hasOwn(loginUsers, id) || loginUsers[id].password !== form.get("password")) {
      showLogin(response, next, true);
      return;
    }
    const now = Date.now();
    for (const [token, session] of loginSessions) {
      if (session.expires <= now) loginSessions.delete(token);
    }
    loginSessions.delete(getSessionToken(request));
    const token = randomUUID();
    loginSessions.set(token, { id, expires: now + sessionLifetime * 1000 });
    redirect(response, next, { "Set-Cookie": sessionCookie(request, token, sessionLifetime) });
    return;
  }
  if (url.pathname === "/logout" && request.method === "POST") {
    loginSessions.delete(getSessionToken(request));
    redirect(response, "/login?next=" + encodeURIComponent(loginDestination(url.searchParams.get("next"))), {
      "Set-Cookie": sessionCookie(request, "", 0)
    });
    return;
  }
  const user = getRequestUser(request);
  if (!isPublicAsset(request) && !user) {
    if (url.pathname.startsWith("/api/")) {
      response.writeHead(401, { ...noIndexHeaders, "Cache-Control": "no-store" });
      response.end();
    } else {
      redirect(response, "/login?next=" + encodeURIComponent(loginDestination(url.pathname)));
    }
    return;
  }

    if (request.url.startsWith("/api/")) {
      if (request.method === "GET") {
        await handleApi(request, response, user);
      } else {
        const operation = pendingMutation.then(() => handleApi(request, response, user));
        pendingMutation = operation.catch(() => {});
        await operation;
      }
      return;
    }
    serveFile(request, response);
  } catch (error) {
    fs.appendFileSync(ERROR_LOG, `${new Date().toISOString()} ${error.stack || error}\n`);
    response.writeHead(500, { ...noIndexHeaders, "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "Server error" }));
  }
}

if (!USE_LOCAL_HTTPS) {
  const server = http.createServer(handleRequest);
  server.listen(PORT, HOST, () => {
    console.log(`Inventory app: http://${HOST}:${PORT}/`);
    console.log("Users: asaka / kumagaya / urawa");
    console.log("Password: 1122");
    scheduleDailyStateBackup();
  });
  server.on("error", (error) => {
    fs.appendFileSync(ERROR_LOG, `${new Date().toISOString()} ${error.stack || error}\n`);
  });
} else {
  const httpServer = http.createServer(handleRequest);
  const httpsServer = https.createServer({
    pfx: fs.readFileSync(PFX_FILE),
    passphrase: PFX_PASSWORD
  }, handleRequest);

  const mixedServer = net.createServer((socket) => {
    socket.once("data", (buffer) => {
      const server = buffer[0] === 22 ? httpsServer : httpServer;
      server.emit("connection", socket);
      socket.unshift(buffer);
      socket.resume();
    });
  })
  .listen(PORT, HOST, () => {
    console.log(`Inventory preview: https://${HOST}:${PORT}/`);
    console.log(`HTTP requests on ${PORT} redirect to HTTPS`);
    console.log("Users: asaka / kumagaya / urawa");
    console.log("Password: 1122");
    scheduleDailyStateBackup();
  });

  mixedServer.on("error", (error) => {
    fs.appendFileSync(ERROR_LOG, `${new Date().toISOString()} ${error.stack || error}\n`);
  });
}
