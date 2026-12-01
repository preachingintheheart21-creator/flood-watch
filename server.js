// Backend monitoring banjir: MQTT -> Firebase RTDB -> REST + SSE + WhatsApp
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const mqtt = require("mqtt");
const admin = require("firebase-admin");
const webpush = require("web-push");
const crypto = require("crypto");

const E = process.env;
const path = require("path");
const PORT = Number(E.PORT) || 3000;
const OFFLINE_MIN = Math.max(1, Number(E.OFFLINE_MENIT) || 10);
const OFFLINE_MS = OFFLINE_MIN * 60 * 1000;
const RETENSI_MS = (Number(E.RETENSI_HARI) || 90) * 86400 * 1000;
const WA_COOLDOWN_MS = 2 * 60 * 1000;
const THRESHOLDS = (() => { const a = Math.max(1, Number(E.BATAS_WASPADA) || 20), b = Math.max(1, Number(E.BATAS_SIAGA) || 30), c = Math.max(1, Number(E.BATAS_BAHAYA) || 40); if (!(a < b && b < c)) throw new Error("Ambang BATAS_WASPADA, BATAS_SIAGA, BATAS_BAHAYA harus berurutan naik"); return { waspada: a, siaga: b, bahaya: c }; })();
const RANK = { OFFLINE: -1, NORMAL: 0, WASPADA: 1, SIAGA: 2, BAHAYA: 3 };
const RANGE = { "1j": 3600e3, "24j": 86400e3, "7h": 7 * 86400e3 };
const LABEL = { OFFLINE: "OFFLINE", NORMAL: "NORMAL", WASPADA: "WASPADA", SIAGA: "SIAGA", BAHAYA: "BAHAYA" };

if (!E.FIREBASE_SERVICE_ACCOUNT || !E.FIREBASE_DB_URL) {
  throw new Error("FIREBASE_SERVICE_ACCOUNT dan FIREBASE_DB_URL wajib diisi pada .env");
}
let serviceAccount;
try { serviceAccount = JSON.parse(E.FIREBASE_SERVICE_ACCOUNT); }
catch { throw new Error("FIREBASE_SERVICE_ACCOUNT bukan JSON valid. Gunakan JSON service account satu baris."); }
admin.initializeApp({ credential: admin.credential.cert(serviceAccount), databaseURL: E.FIREBASE_DB_URL });
const db = admin.database();

const PUSH_ON = !!(E.VAPID_PUBLIC && E.VAPID_PRIVATE);
if (PUSH_ON) webpush.setVapidDetails(E.VAPID_SUBJECT || "mailto:admin@example.com", E.VAPID_PUBLIC, E.VAPID_PRIVATE);
const subKey = (endpoint) => crypto.createHash("sha256").update(endpoint).digest("hex").slice(0, 40);

const latest = Object.create(null);   // id -> data terakhir (cache memori)
const hist = Object.create(null);     // id -> [{ts, tinggi}] 15 menit terakhir, untuk laju kenaikan
const lastWA = Object.create(null);   // id -> waktu WA terakhir
const clients = new Set();
let mqttConnected = false;
let mqttClient = null;

// ---------- util ----------
const nama = (id) => latest[id]?.nama || id;
const wib = (ts) => new Date(ts).toLocaleString("id-ID", { timeZone: "Asia/Jakarta" });

function broadcast(obj) {
  const s = `data: ${JSON.stringify(obj)}\n\n`;
  for (const res of clients) { try { res.write(s); } catch { clients.delete(res); } }
}

async function kirimWA(pesan) {
  if (!E.FONNTE_TOKEN || !E.WA_TARGETS) {
    console.warn("WA dilewati: FONNTE_TOKEN atau WA_TARGETS kosong di .env");
    return false;
  }
  try {
    const form = new FormData(); // format sama dengan curl -F
    form.append("target", E.WA_TARGETS);
    form.append("message", pesan);
    const r = await fetch("https://api.fonnte.com/send", {
      method: "POST",
      headers: { Authorization: E.FONNTE_TOKEN },
      body: form,
      signal: AbortSignal.timeout(15000),
    });
    const hasil = await r.json();
    const sukses = r.ok && hasil.status === true;
    console.log("Respons Fonnte:", sukses ? "diterima" : `ditolak (${hasil.reason || r.status})`);
    return sukses;
  } catch (e) {
    console.error("WA gagal:", e.message);
    return false;
  }
}

async function kirimPush(title, body, level, id) {
  if (!PUSH_ON) return;
  try {
    const snap = await db.ref("push").once("value");
    const tugas = [];
    snap.forEach((c) => {
      const sub = c.val().sub;
      tugas.push(
        webpush
          .sendNotification(sub, JSON.stringify({ title, body, level, tag: id, url: "/" }), { TTL: 3600, urgency: "high" })
          .catch((err) => {
            // langganan sudah tidak berlaku: hapus
            if (err.statusCode === 404 || err.statusCode === 410) return db.ref(`push/${c.key}`).remove();
            console.error("Push gagal:", err.statusCode || err.message);
          })
      );
    });
    await Promise.all(tugas);
  } catch (err) {
    console.error("Push error:", err.message);
  }
}

function laju(id, ts, tinggi) {
  const h = (hist[id] = (hist[id] || []).filter((p) => ts - p.ts <= 15 * 60e3));
  h.push({ ts, tinggi });
  if (h.length < 2) return 0;
  const a = h[0];
  const menit = (ts - a.ts) / 60e3;
  return menit > 0 ? +((tinggi - a.tinggi) / menit).toFixed(2) : 0; // cm/menit
}

// ---------- perubahan status ----------
async function ubahStatus(id, dari, ke, tinggi, ts) {
  if (dari === ke) return;
  const naik = RANK[ke] > RANK[dari];
  // WA: eskalasi ke WASPADA ke atas, kembali NORMAL dari level tinggi, atau OFFLINE
  const pulih = dari === "OFFLINE" && ke !== "OFFLINE";
  const perluWA =
    ke === "OFFLINE" || pulih ||
    (naik && RANK[ke] >= 1) ||
    (ke === "NORMAL" && RANK[dari] >= 1);
  const cooldownOk = ke === "BAHAYA" || pulih || !lastWA[id] || ts - lastWA[id] > WA_COOLDOWN_MS;

  console.log(`Status ${id}: ${dari} -> ${ke} | perluWA=${!!perluWA} cooldownOk=${!!cooldownOk}`);

  let terkirim = false;
  if (perluWA && cooldownOk) {
    const pesan =
      ke === "OFFLINE"
        ? `[PERINGATAN] ${nama(id)} tidak mengirim data sejak ${wib(ts - OFFLINE_MS)}. Cek perangkat.`
        : `[${LABEL[ke]}] ${nama(id)}: tinggi air ${tinggi.toFixed(1)} cm (${wib(ts)}). ` +
          (pulih ? "Perangkat kembali mengirim data. " : "") +
          (ke === "BAHAYA" ? "Ikuti SOP evakuasi." : ke === "NORMAL" ? "Kondisi kembali normal." : "Tingkatkan kewaspadaan.");
    terkirim = await kirimWA(pesan);
    await kirimPush(`${LABEL[ke]}: ${nama(id)}`, pesan, ke, id);
    lastWA[id] = ts;
  }
  const ev = { ts, node: id, dari, ke, tinggi, wa: { terkirim, waktu: terkirim ? ts : null } };
  await db.ref("events").push(ev);
  broadcast({ type: "event", ...ev });
}

// ---------- terima data MQTT ----------
function valid(p) {
  return !!p && typeof p.id === "string" && /^NODE-[1-3]$/.test(p.id) && Number.isFinite(p.tinggi_air_cm) && p.tinggi_air_cm >= 0 && p.tinggi_air_cm <= 1000 && Object.prototype.hasOwnProperty.call(RANK, p.status) && p.status !== "OFFLINE" && (p.seq == null || (Number.isSafeInteger(p.seq) && p.seq >= 0));
}

async function olahData(topic, buf) {
  let p;
  try { p = JSON.parse(buf.toString()); } catch { return console.warn("JSON rusak:", topic); }
  if (!valid(p)) return console.warn("Payload ditolak:", topic);

  const ts = Date.now(); // pakai waktu server, RTC perangkat bisa salah
  const id = p.id;
  const parts = String(topic).split("/");
  if (parts.length >= 3 && parts[parts.length - 2] !== id) return console.warn("ID payload tidak cocok dengan topic:", topic, id);
  const prev = latest[id]?.status || "NORMAL";
  const status = p.zona_mati ? "BAHAYA" : p.status;

  // statistik keandalan: hitung pesan hilang dari nomor urut (seq)
  const stat = latest[id]?.statistik || { diterima: 0, diterima_berurutan: 0, hilang: 0, diharapkan: 0, seq_terakhir: null, restart: 0, pdr: null };
  if (Number.isSafeInteger(p.seq)) {
    if (stat.seq_terakhir != null && p.seq === stat.seq_terakhir) {
      return console.warn("Pesan MQTT duplikat diabaikan:", id, p.seq);
    }
    if (stat.seq_terakhir == null) {
      // Baseline dimulai dari paket pertama yang terlihat oleh backend.
      stat.diharapkan += 1;
    } else if (p.seq > stat.seq_terakhir) {
      const delta = p.seq - stat.seq_terakhir;
      stat.diharapkan += delta;
      stat.hilang += delta - 1;
    } else {
      // seq turun: perangkat restart. Mulai hitungan urutan baru.
      stat.restart += 1;
      stat.diharapkan += 1;
    }
    stat.seq_terakhir = p.seq;
    stat.diterima += 1;
    stat.diterima_berurutan = (stat.diterima_berurutan || 0) + 1;
    stat.pdr = stat.diharapkan ? +((100 * stat.diterima_berurutan) / stat.diharapkan).toFixed(2) : null;
  } else {
    stat.diterima += 1;
    stat.pdr = null; // PDR hanya dapat dihitung bila firmware mengirim seq.
  }

  const data = {
    id, nama: latest[id]?.nama || id, peta: latest[id]?.peta || null, lokasi: latest[id]?.lokasi || null, ts,
    waktu_perangkat: p.waktu || null,
    tinggi: p.tinggi_air_cm, jarak: p.jarak_cm,
    seq: Number.isInteger(p.seq) ? p.seq : null, statistik: stat,
    status, zona_mati: !!p.zona_mati, relay: !!p.relay,
    laju_cm_menit: laju(id, ts, p.tinggi_air_cm),
    kesehatan: { rtc: !!p.rtc_valid, sd: p.sd_status === "AKTIF", wifi: p.wifi_status === "TERHUBUNG", suhu_rtc: p.suhu_rtc ?? null },
  };
  latest[id] = data;

  await Promise.all([
    db.ref(`latest/${id}`).set(data),
    db.ref(`readings/${id}`).push({ ts, seq: data.seq, tinggi: data.tinggi, jarak: data.jarak, status, zona_mati: data.zona_mati, relay: data.relay }),
  ]);
  broadcast({ type: "reading", ...data });
  await ubahStatus(id, prev, status, data.tinggi, ts);
}

// ---------- watchdog offline ----------
setInterval(async () => {
  try {
    const now = Date.now();
    for (const [id, d] of Object.entries(latest)) {
      if (d.ts && d.status !== "OFFLINE" && now - d.ts > OFFLINE_MS) {
        const dari = d.status;
        d.status = "OFFLINE";
        await db.ref(`latest/${id}/status`).set("OFFLINE");
        broadcast({ type: "reading", ...d });
        await ubahStatus(id, dari, "OFFLINE", d.tinggi, now);
      }
    }
  } catch (err) { console.error("Watchdog offline gagal:", err.message); }
}, Math.min(60e3, OFFLINE_MS / 3));

// ---------- retensi data ----------
async function bersihkan() {
  const batas = Date.now() - RETENSI_MS;
  for (const id of Object.keys(latest)) {
    const snap = await db.ref(`readings/${id}`).orderByChild("ts").endAt(batas).limitToFirst(2000).once("value");
    const upd = {};
    snap.forEach((c) => { upd[c.key] = null; });
    if (Object.keys(upd).length) await db.ref(`readings/${id}`).update(upd);
  }
}
setInterval(() => bersihkan().catch(console.error), 24 * 3600e3).unref?.();

// ---------- REST + SSE ----------
const app = express();
const allowedOrigins = (E.CORS_ORIGINS || "").split(",").map((v) => v.trim()).filter(Boolean);
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});
if (allowedOrigins.length) app.use(cors({ origin(origin, cb) {
  if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
  return cb(new Error("Origin tidak diizinkan"));
} }));
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public"), { etag: true, maxAge: E.NODE_ENV === "production" ? "1h" : 0 }));

function validId(id) { return /^NODE-[1-3]$/.test(String(id || "")); }
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const adminOnly = (req, res, next) => {
  if (!E.API_KEY || E.API_KEY.length < 24) return res.status(503).json({ error: "API_KEY admin belum dikonfigurasi dengan aman" });
  return safeEqual(req.get("x-api-key") || "", E.API_KEY) ? next() : res.status(401).json({ error: "Tidak diizinkan" });
};
const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.get("/api/health", (req, res) => res.set("Cache-Control", "no-store").json({ ok: true, mqtt: mqttConnected, firebase: true, offline_minutes: OFFLINE_MIN, thresholds: THRESHOLDS, uptime_seconds: Math.floor(process.uptime()), server_time: Date.now() }));
app.get("/api/nodes", (req, res) => res.set("Cache-Control", "no-store").json(Object.values(latest)));

app.get("/api/nodes/:id/readings", asyncRoute(async (req, res) => {
  if (!validId(req.params.id)) return res.status(400).json({ error: "ID node tidak valid" });
  const span = RANGE[req.query.range || "24j"];
  if (!span) return res.status(400).json({ error: "range: 1j, 24j, atau 7h" });
  const since = Date.now() - span;
  const snap = await db.ref(`readings/${req.params.id}`).orderByChild("ts").startAt(since).once("value");
  const bucket = span / 240, out = new Map();
  snap.forEach((c) => {
    const r = c.val(), k = Math.floor((r.ts - since) / bucket), o = out.get(k);
    if (!o || r.tinggi > o.tinggi) out.set(k, { ts: r.ts, tinggi: r.tinggi, status: r.status }); // ambil puncak per bucket
  });
  res.set("Cache-Control", "no-store").json([...out.values()].sort((a, b) => a.ts - b.ts));
}));

app.get("/api/events", asyncRoute(async (req, res) => {
  const n = Math.max(1, Math.min(Number(req.query.limit) || 50, 200));
  const snap = await db.ref("events").orderByChild("ts").limitToLast(n).once("value");
  const arr = [];
  snap.forEach((c) => { arr.push(c.val()); });
  res.set("Cache-Control", "no-store").json(arr.reverse());
}));

app.get("/api/evakuasi", asyncRoute(async (req, res) => {
  const snap = await db.ref("evakuasi").once("value");
  const a = [];
  snap.forEach((c) => { a.push({ id: c.key, ...c.val() }); });
  res.json(a);
}));

app.get("/api/push/key", (req, res) =>
  PUSH_ON ? res.json({ key: E.VAPID_PUBLIC }) : res.status(503).json({ key: null })
);

app.post("/api/push/subscribe", asyncRoute(async (req, res) => {
  const sub = req.body;
  if (!PUSH_ON || !sub?.endpoint?.startsWith("https://") || !sub.keys?.p256dh || !sub.keys?.auth)
    return res.status(400).json({ error: "Langganan tidak valid" });
  await db.ref(`push/${subKey(sub.endpoint)}`).set({ sub: { endpoint: sub.endpoint, keys: sub.keys }, ts: Date.now() });
  res.json({ ok: true });
}));

app.post("/api/push/unsubscribe", asyncRoute(async (req, res) => {
  if (req.body?.endpoint) await db.ref(`push/${subKey(req.body.endpoint)}`).remove();
  res.json({ ok: true });
}));

app.get("/api/export/:id.csv", adminOnly, asyncRoute(async (req, res) => {
  if (!validId(req.params.id)) return res.status(400).json({ error: "ID node tidak valid" });
  const snap = await db.ref(`readings/${req.params.id}`).orderByChild("ts").once("value");
  const rows = ["waktu_wib,tinggi_cm,jarak_cm,status,zona_mati,relay"];
  const csv = (v) => {
    let x = v == null ? "" : String(v);
    if (/^[=+@\-\t\r]/.test(x)) x = "'" + x;
    return '"' + x.replace(/"/g, '""') + '"';
  };
  snap.forEach((c) => {
    const r = c.val();
    rows.push([wib(r.ts), r.tinggi, r.jarak, r.status, r.zona_mati, r.relay].map(csv).join(","));
  });
  res.setHeader("Content-Disposition", `attachment; filename="${req.params.id}-readings.csv"`);
  res.type("text/csv; charset=utf-8").send("\uFEFF" + rows.join("\r\n"));
}));

app.get("/api/stream", (req, res) => {
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.flushHeaders();
  res.write(`data: ${JSON.stringify({ type: "snapshot", nodes: Object.values(latest) })}\n\n`);
  clients.add(res);
  const ping = setInterval(() => { if (!res.writableEnded) res.write(": ping\n\n"); }, 25e3);
  req.on("close", () => { clearInterval(ping); clients.delete(res); });
});

// ---------- start ----------
(async () => {
  // muat info node dan data terakhir dari database
  const [nodes, lt] = await Promise.all([db.ref("nodes").once("value"), db.ref("latest").once("value")]);
  lt.forEach((c) => { latest[c.key] = c.val(); });
  nodes.forEach((c) => {
    if (!validId(c.key)) return;
    const meta = c.val() || {};
    latest[c.key] = { ...(latest[c.key] || { ts: 0, status: "OFFLINE" }), id: c.key, nama: meta.nama || c.key, peta: meta.peta || null, lokasi: meta.lokasi || null };
  });
  for (const d of Object.values(latest)) if (!d.ts || Date.now() - d.ts > OFFLINE_MS) d.status = "OFFLINE";
  for (const d of Object.values(latest)) if (d.status === "OFFLINE" && d.ts) await db.ref(`latest/${d.id}/status`).set("OFFLINE");

  if (!E.MQTT_URL) throw new Error("MQTT_URL belum diisi pada file .env");
  mqttClient = mqtt.connect(E.MQTT_URL, {
    username: E.MQTT_USER, password: E.MQTT_PASS,
    reconnectPeriod: 5000, connectTimeout: 30_000,
    rejectUnauthorized: true,
  });
  mqttClient.on("connect", () => {
    mqttConnected = true;
    console.log("MQTT terhubung");
    mqttClient.subscribe(E.MQTT_TOPIC || "banjir/+/data", { qos: 1 }, (err) => {
      if (err) console.error("Subscribe MQTT gagal:", err.message);
    });
  });
  mqttClient.on("reconnect", () => { mqttConnected = false; console.warn("Mencoba menghubungkan ulang MQTT..."); });
  mqttClient.on("close", () => { mqttConnected = false; });
  mqttClient.on("offline", () => { mqttConnected = false; });
  mqttClient.on("error", (e) => console.error("MQTT error:", e.message));
  mqttClient.on("message", (t, m) => olahData(t, m).catch((e) => console.error("Olah data gagal:", e.message)));

  const server = app.listen(PORT, () => console.log(`Dashboard/API berjalan di http://localhost:${PORT}`));
  const stop = () => {
    console.log("Menutup server...");
    for (const c of clients) c.end();
    mqttClient?.end(true);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
})().catch((err) => {
  console.error("Gagal menjalankan backend:", err.message);
  process.exit(1);
});

app.use((err, req, res, next) => {
  console.error("API error:", err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Terjadi kesalahan pada server" });
});
