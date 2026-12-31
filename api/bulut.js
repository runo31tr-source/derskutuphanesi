// Ders Kütüphanesi – İsteğe bağlı bulut yedeği (Vercel sunucu fonksiyonu)
// Arkadaş sistemiyle aynı Upstash Redis veritabanını kullanır (KV_REST_API_URL / KV_REST_API_TOKEN).
// Saklanan: rastgele 10 karakterlik bulut kodu altında, PIN ile korunan profil ilerlemesi.
// Ad, e-posta, telefon saklanmaz. Yedek son kayıttan 1 yıl sonra kendiliğinden silinir.
const crypto = require("crypto");
const URL_ = process.env.S_KV_REST_API_URL || process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOK = process.env.S_KV_REST_API_TOKEN || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const KEEP = 60 * 60 * 24 * 365;
const MAX = 900 * 1024;
const LIMIT = new Map();
async function cmd(...args) {
  const r = await fetch(URL_, { method: "POST", headers: { Authorization: "Bearer " + TOK, "Content-Type": "application/json" }, body: JSON.stringify(args) });
  if (!r.ok) throw new Error("db");
  return (await r.json()).result;
}
const sha = x => crypto.createHash("sha256").update(String(x)).digest("hex");
const hashPin = (id, pin, salt) => crypto.scryptSync(String(pin), salt + "|" + id, 32).toString("hex");
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!URL_ || !TOK) return res.status(503).json({ error: "not-configured" });
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const ip = String(req.headers["x-forwarded-for"] || "x").split(",")[0].trim();
  const now = Date.now(), r = LIMIT.get(ip) || { n: 0, t: now };
  if (now - r.t > 3600e3) { r.n = 0; r.t = now; }
  r.n++; LIMIT.set(ip, r);
  if (r.n > 120) return res.status(429).json({ error: "limit" });
  let b = req.body;
  if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = {}; } }
  b = b || {};
  const id = String(b.id || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const pin = String(b.pin || "");
  if (!/^[A-Z0-9]{10}$/.test(id) || (b.op !== "sync" && !/^[0-9]{4,6}$/.test(pin))) return res.status(400).json({ error: "bad" });
  const key = "dk:b:" + id;
  try {
    // Aynı koda çok fazla yanlış PIN denemesini engelle
    const fails = +(await cmd("GET", "dk:bf:" + id)) || 0;
    if (fails >= 10) return res.status(429).json({ error: "locked" });
    const cur = await cmd("GET", key);
    const o = cur ? JSON.parse(cur) : null;
    const check = () => o && crypto.timingSafeEqual(Buffer.from(hashPin(id, pin, o.s), "hex"), Buffer.from(o.h, "hex"));
    const fail = async () => { await cmd("SET", "dk:bf:" + id, String(fails + 1), "EX", 3600); return res.status(403).json({ error: "pin" }); };
    if (b.op === "save") {
      const data = String(b.data || "");
      if (!data || Buffer.byteLength(data) > MAX) return res.status(413).json({ error: "size" });
      try { JSON.parse(data); } catch (e) { return res.status(400).json({ error: "data" }); }
      if (o && !check()) return fail();
      const s = o ? o.s : crypto.randomBytes(8).toString("hex");
      const tok = crypto.randomBytes(16).toString("hex");
      await cmd("SET", key, JSON.stringify({ s, h: hashPin(id, pin, s), th: sha(tok), data, t: Date.now() }), "EX", KEEP);
      return res.status(200).json({ ok: true, tok });
    }
    if (b.op === "sync") { // otomatik eşitleme: PIN yerine kayıtta verilen eşitleme anahtarı
      const tok = String(b.tok || "");
      if (!o) return res.status(404).json({ error: "none" });
      if (!/^[0-9a-f]{32}$/.test(tok) || !o.th || !crypto.timingSafeEqual(Buffer.from(sha(tok), "hex"), Buffer.from(o.th, "hex"))) return fail();
      const data = String(b.data || "");
      if (!data || Buffer.byteLength(data) > MAX) return res.status(413).json({ error: "size" });
      try { JSON.parse(data); } catch (e) { return res.status(400).json({ error: "data" }); }
      o.data = data; o.t = Date.now();
      await cmd("SET", key, JSON.stringify(o), "EX", KEEP);
      return res.status(200).json({ ok: true });
    }
    if (!o) return res.status(404).json({ error: "none" });
    if (!check()) return fail();
    if (b.op === "load") return res.status(200).json({ data: o.data, t: o.t });
    if (b.op === "delete") { await cmd("DEL", key); return res.status(200).json({ ok: true }); }
    return res.status(400).json({ error: "op" });
  } catch (e) {
    return res.status(502).json({ error: "db" });
  }
};
