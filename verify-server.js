// MoodieFoodie server (Node 18+, `npm i express`).
//  * Payment claims: the app sends every UTR here. A claim is auto-approved only when a real gateway
//    webhook already reported that payment; otherwise it waits as "pending" for YOU to approve in /admin.
//  * Tracking: the app reports sign-ups and a heartbeat so /admin can show who is online and how many devices use it.
//  * Admin page: http://localhost:3000/admin  (password = ADMIN_PASSWORD in settings.env next to this file)

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// Tiny .env loader (no dependency). Real environment variables win over the file.
["settings.env", ".env"].forEach(f => {   // either file name works
  try {
    fs.readFileSync(path.join(__dirname, f), "utf8").split(/\r?\n/).forEach(l => {
      const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
      if (m && m[2] && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    });
  } catch (e) { /* file not present: fine */ }
});

const app = express();
// On a host (Render, Railway...) requests arrive through one proxy; locally they come straight in.
app.set("trust proxy", process.env.PORT ? 1 : "loopback");
app.use(express.json({ limit: "10kb" }));
// CORS for the public app endpoints only. Admin routes are same-origin (no CORS headers at all).
app.use((req, res, next) => {
  if (req.path.startsWith("/admin")) return next();
  res.set("Access-Control-Allow-Origin", "*"); res.set("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const AMOUNT = 59, DAY = 864e5, ONLINE_MS = 90 * 1000;
const payments = new Map(); // real gateway-reported payments: utr -> { utr, amount, order, paidAt, claimedBy }

// ---------- database ----------
// If MONGODB_URI is set (free MongoDB Atlas), everything is saved there and survives restarts/redeploys.
// Otherwise it falls back to a local data.json file (fine on your own computer, NOT on free hosting).
const DB_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
let db = { users: {}, devices: {}, claims: {} };
let mcol = null, timer = null, writing = Promise.resolve();
const readFile = () => { try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch (e) { return null; } };
async function initDb() {
  const local = readFile();
  if (process.env.MONGODB_URI) {
    const { MongoClient } = require("mongodb");
    const client = new MongoClient(process.env.MONGODB_URI);
    await client.connect();
    mcol = client.db(process.env.MONGODB_DB || "moodiefoodie").collection("state");
    const doc = await mcol.findOne({ _id: "db" });
    if (doc && doc.json) db = Object.assign(db, JSON.parse(doc.json));
    else if (local) { db = Object.assign(db, local); console.log("Imported your existing data.json into MongoDB."); flush(); }
    console.log("Database: MongoDB (data is kept safely)");
  } else {
    if (local) db = Object.assign(db, local);
    console.log("Database: local data.json file" + (process.env.PORT ? "  WARNING: on free hosting this file is wiped on restart. Set MONGODB_URI." : ""));
  }
}
const flush = () => {
  clearTimeout(timer); timer = null;
  if (mcol) { writing = writing.then(() => mcol.replaceOne({ _id: "db" }, { _id: "db", json: JSON.stringify(db), at: Date.now() }, { upsert: true })).catch(e => console.error("Could not save to MongoDB:", e.message)); return writing; }
  try { fs.writeFileSync(DB_FILE + ".tmp", JSON.stringify(db)); fs.renameSync(DB_FILE + ".tmp", DB_FILE); } catch (e) { console.error("Could not save data.json:", e.message); }
  return Promise.resolve();
};
const save = () => { if (!timer) timer = setTimeout(flush, 500); };
["SIGINT", "SIGTERM"].forEach(s => process.on(s, () => { flush().then(() => process.exit(0)); }));

const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
const hits = new Map();
const limited = (ip, bucket, max, ms) => { const k = bucket + ip, n = Date.now(), a = (hits.get(k) || []).filter(t => n - t < ms); a.push(n); hits.set(k, a); return a.length > max; };
setInterval(() => { const n = Date.now(); hits.forEach((a, k) => { if (!a.some(t => n - t < 3600e3)) hits.delete(k); }); }, 600e3).unref();

function upsertUser(u) {
  if (!u || typeof u.key !== "string" || !/^[ep]\S{3,120}$/.test(u.key)) return null;
  const r = db.users[u.key] || (db.users[u.key] = { key: u.key, name: "", id: "", joined: Date.now(), lastSeen: 0, premiumUntil: 0, revoked: false });
  if (u.name) r.name = clip(u.name, 80);
  if (u.disp) r.id = clip(u.disp, 120);
  return r;
}
function grant(key, days, name) {
  const u = upsertUser({ key, name }); if (!u) return null;
  u.premiumUntil = Math.max(Date.now(), u.premiumUntil || 0) + days * DAY; u.revoked = false; save(); return u;
}
const subOf = key => {
  const u = db.users[key]; if (!u) return { status: "none" };
  if (u.revoked) return { status: "revoked" };
  if (u.premiumUntil > Date.now()) return { status: "approved", until: u.premiumUntil };
  return { status: "none" };
};

// ---------- public: tracking ----------
app.post("/track/ping", (req, res) => {
  if (limited(req.ip, "ping", 60, 60e3)) return res.sendStatus(429);
  const { dev, standalone, installed, user } = req.body || {};
  if (typeof dev !== "string" || !/^[\w-]{6,64}$/.test(dev)) return res.sendStatus(400);
  const now = Date.now(), d = db.devices[dev] || (Object.keys(db.devices).length > 200000 ? null : (db.devices[dev] = { dev, first: now, installed: false, standalone: false }));
  if (!d) return res.sendStatus(503);
  d.last = now; d.standalone = !!standalone || d.standalone; if (installed) d.installed = true;
  d.ua = clip(req.get("user-agent"), 120);
  const u = upsertUser(user);
  if (u) { u.lastSeen = now; d.user = u.key; }
  save(); res.json({ ok: true, sub: u ? subOf(u.key) : { status: "none" } });
});

// ---------- public: payments ----------
// Optional: your payment gateway/bank calls this. Disabled unless WEBHOOK_SECRET is set (otherwise anyone could fake payments).
app.post("/webhook", (req, res) => {
  const s = process.env.WEBHOOK_SECRET;
  if (!s) return res.status(403).send("Webhook disabled: set WEBHOOK_SECRET in settings.env");
  const given = Buffer.from(String(req.get("x-webhook-secret") || "")), want = Buffer.from(s);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.sendStatus(401);
  const { utr, amount, order, paidAt } = req.body || {};
  payments.set(String(utr), { utr: String(utr), amount: Number(amount), order, paidAt: paidAt || Date.now(), claimedBy: null });
  res.sendStatus(200);
});

app.post("/verify", (req, res) => {
  if (limited(req.ip, "verify", 20, 10 * 60e3)) return res.status(429).json({ verified: false, reason: "Too many attempts. Please wait a few minutes." });
  const { utr, order, amount, startedAt, user } = req.body || {};
  const no = reason => res.json({ verified: false, reason });
  const U = String(utr || "");
  if (!/^\d{12}$/.test(U)) return no("Enter a valid 12-digit UTR.");
  if (typeof user !== "string" || !upsertUser({ key: user })) return no("Please log in again and retry.");
  const c = db.claims[U], p = payments.get(U);
  if (c && c.user !== user) return no("This UTR has already been used.");
  if (c && c.status === "approved") return res.json({ verified: true, until: c.until });
  if (c && c.status === "rejected") return no("This payment reference was rejected. Please contact support.");

  if (!p) { // nothing from the bank yet: record the claim and wait for the admin
    if (!c) { db.claims[U] = { utr: U, user, name: db.users[user].name, uid: db.users[user].id, order: clip(order, 40), amount: AMOUNT, at: Date.now(), status: "pending" }; save(); }
    return res.json({ verified: false, pending: true });
  }
  if (p.claimedBy) return no("This UTR has already been used.");
  if (p.order !== order) return no("This UTR belongs to a different payment.");
  if (p.amount !== AMOUNT || Number(amount) !== AMOUNT) return no("Payment amount does not match.");
  if (p.paidAt < Number(startedAt) - 60 * 1000) return no("This payment was made before this checkout started.");
  p.claimedBy = user;
  const u = grant(user, 30);
  db.claims[U] = { utr: U, user, name: u.name, uid: u.id, order: clip(order, 40), amount: AMOUNT, at: Date.now(), status: "approved", until: u.premiumUntil, by: "auto", decidedAt: Date.now() };
  save(); res.json({ verified: true, until: u.premiumUntil });
});

// The app polls this while a payment is pending.
app.get("/status", (req, res) => {
  const key = String(req.query.user || ""), s = subOf(key);
  if (s.status === "approved") return res.json(s);
  const mine = Object.values(db.claims).filter(c => c.user === key).sort((a, b) => b.at - a.at)[0];
  res.json({ status: mine ? mine.status : "none" });
});

// ---------- the app itself (so app + admin + data live on ONE address) ----------
app.get(["/", "/index.html"], (req, res) => { res.set("Cache-Control", "no-cache"); res.sendFile(path.join(__dirname, "index.html")); });
app.get("/healthz", (req, res) => res.send("ok"));

// ---------- admin ----------
const GENERATED = !process.env.ADMIN_PASSWORD;
const ADMIN_PW = process.env.ADMIN_PASSWORD || crypto.randomBytes(6).toString("base64url");
const SECRET = GENERATED ? crypto.randomBytes(32) : crypto.createHash("sha256").update("mf-session:" + ADMIN_PW).digest();
const sig = v => crypto.createHmac("sha256", SECRET).update(v).digest("base64url");
const sha = s => crypto.createHash("sha256").update(String(s)).digest();
const cookieOf = req => (req.get("cookie") || "").split(/;\s*/).map(c => c.split("=")).find(p => p[0] === "mf_admin");
function authed(req) {
  const c = cookieOf(req); if (!c) return false;
  const [exp, s] = String(c[1] || "").split("."); if (!exp || !s || Number(exp) < Date.now()) return false;
  const a = Buffer.from(s), b = Buffer.from(sig(exp)); return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const noCache = res => res.set({ "Cache-Control": "no-store", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
app.get("/admin", (req, res) => { noCache(res); res.set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'"); res.sendFile(path.join(__dirname, "admin.html")); });
app.get("/admin/admin.js", (req, res) => { noCache(res); res.sendFile(path.join(__dirname, "admin.js")); });

app.post("/admin/login", (req, res) => {
  noCache(res);
  const recent = (hits.get("login" + req.ip) || []).filter(t => Date.now() - t < 10 * 60e3);
  if (recent.length >= 8) return res.status(429).json({ error: "Too many wrong attempts. Try again in 10 minutes." });
  if (!crypto.timingSafeEqual(sha(req.body && req.body.password), sha(ADMIN_PW))) { recent.push(Date.now()); hits.set("login" + req.ip, recent); return res.status(401).json({ error: "Wrong password." }); }
  hits.delete("login" + req.ip);
  const exp = String(Date.now() + 8 * 3600e3);
  res.set("Set-Cookie", `mf_admin=${exp}.${sig(exp)}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=28800${req.secure ? "; Secure" : ""}`);
  res.json({ ok: true });
});
app.use("/admin/api", (req, res, next) => {
  noCache(res);
  if (!authed(req)) return res.status(401).json({ error: "Not logged in." });
  if (req.method !== "GET" && req.get("x-admin") !== "1") return res.status(403).json({ error: "Bad request." });
  next();
});
app.post("/admin/api/logout", (req, res) => { res.set("Set-Cookie", "mf_admin=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0"); res.json({ ok: true }); });

app.get("/admin/api/summary", (req, res) => {
  const now = Date.now(), U = Object.values(db.users), D = Object.values(db.devices), C = Object.values(db.claims);
  const paid = C.filter(c => c.status === "approved");
  res.json({
    now, registered: U.length, premiumActive: U.filter(u => !u.revoked && u.premiumUntil > now).length,
    pending: C.filter(c => c.status === "pending").length, paidCount: paid.length, revenue: paid.reduce((s, c) => s + (c.amount || 0), 0),
    onlineDevices: D.filter(d => now - d.last < ONLINE_MS).length, onlineUsers: U.filter(u => now - u.lastSeen < ONLINE_MS).length,
    active24h: D.filter(d => now - d.last < DAY).length, devices: D.length, installed: D.filter(d => d.installed || d.standalone).length
  });
});
app.get("/admin/api/payments", (req, res) => res.json({ now: Date.now(), items: Object.values(db.claims).sort((a, b) => (a.status === "pending" ? 0 : 1) - (b.status === "pending" ? 0 : 1) || b.at - a.at) }));
app.get("/admin/api/users", (req, res) => {
  const now = Date.now(), devs = {}; Object.values(db.devices).forEach(d => { if (d.user) devs[d.user] = (devs[d.user] || 0) + 1; });
  res.json({ now, items: Object.values(db.users).map(u => ({ ...u, online: now - u.lastSeen < ONLINE_MS, devices: devs[u.key] || 0 })).sort((a, b) => b.lastSeen - a.lastSeen) });
});
const daysOf = v => Math.min(366, Math.max(1, Math.floor(Number(v) || 30)));
app.post("/admin/api/claims/:utr/approve", (req, res) => {
  const c = db.claims[req.params.utr]; if (!c) return res.status(404).json({ error: "No such payment." });
  const u = grant(c.user, daysOf(req.body && req.body.days), c.name);
  Object.assign(c, { status: "approved", until: u.premiumUntil, by: "admin", decidedAt: Date.now() }); save(); res.json({ ok: true });
});
app.post("/admin/api/claims/:utr/reject", (req, res) => {
  const c = db.claims[req.params.utr]; if (!c) return res.status(404).json({ error: "No such payment." });
  Object.assign(c, { status: "rejected", by: "admin", decidedAt: Date.now() }); save(); res.json({ ok: true });
});
// Give Premium to a user by hand (optionally recording the UTR so it shows in the payments list).
app.post("/admin/api/users/grant", (req, res) => {
  const { key, days, utr } = req.body || {}; if (!db.users[key]) return res.status(404).json({ error: "No such user." });
  if (utr && !/^\d{12}$/.test(String(utr))) return res.status(400).json({ error: "UTR must be 12 digits." });
  if (utr && db.claims[utr] && db.claims[utr].user !== key) return res.status(409).json({ error: "That UTR belongs to another user." });
  const u = grant(key, daysOf(days));
  if (utr) db.claims[utr] = { ...(db.claims[utr] || { utr, user: key, name: u.name, uid: u.id, order: "manual", amount: AMOUNT, at: Date.now() }), status: "approved", until: u.premiumUntil, by: "admin", decidedAt: Date.now() };
  save(); res.json({ ok: true });
});
app.post("/admin/api/users/revoke", (req, res) => {
  const u = db.users[(req.body || {}).key]; if (!u) return res.status(404).json({ error: "No such user." });
  u.premiumUntil = 0; u.revoked = true; save(); res.json({ ok: true });
});

const PORT = Number(process.env.PORT) || 3000;
initDb().then(() => app.listen(PORT, err => {
  if (err) {   // Express 5 reports startup failures here (for example the port is already in use)
    console.error("\nCould NOT start: " + (err.code === "EADDRINUSE" ? "port 3000 is already in use." : err.message));
    if (err.code === "EADDRINUSE") console.error("An older copy of this server is probably still running (it would use the OLD password).\nStop it, then start again:\n  1) netstat -ano | findstr :3000      (note the number at the end of the LISTENING line)\n  2) taskkill /PID <that number> /F\nOr open Task Manager (Ctrl+Shift+Esc) and End task on \"Node.js JavaScript Runtime\".\n");
    process.exit(1);
  }
  console.log("Server running ->  http://localhost:" + PORT + "");
  console.log("Admin page     ->  http://localhost:" + PORT + "/admin");
  console.log(GENERATED ? `Admin password (random, changes every restart; set ADMIN_PASSWORD in settings.env to keep one): ${ADMIN_PW}` : "Admin password: taken from ADMIN_PASSWORD");
  if (!process.env.WEBHOOK_SECRET) console.log("Gateway webhook: disabled (set WEBHOOK_SECRET in settings.env if you use one)");
})).catch(e => { console.error("Could NOT start (database problem):", e.message); process.exit(1); });
