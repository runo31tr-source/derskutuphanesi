// Ders Kütüphanesi – Ödev teslimi (Vercel sunucu fonksiyonu)
// Öğretmen ödevi oluştururken gizli bir anahtar (tk) kaydeder; öğrenciler teslimlerini gönderir,
// teslimleri yalnızca bu anahtarı bilen öğretmen listeleyebilir. Sadece takma ad, avatar ve
// tamamlanan konu adları saklanır. Kayıtlar 120 gün sonra kendiliğinden silinir.
const crypto = require("crypto");
const URL_ = process.env.S_KV_REST_API_URL || process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOK = process.env.S_KV_REST_API_TOKEN || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const KEEP = 60 * 60 * 24 * 120;
const LIMIT = new Map();
async function cmd(...args) {
  const r = await fetch(URL_, { method: "POST", headers: { Authorization: "Bearer " + TOK, "Content-Type": "application/json" }, body: JSON.stringify(args) });
  if (!r.ok) throw new Error("db");
  return (await r.json()).result;
}
const sha = x => crypto.createHash("sha256").update(String(x)).digest("hex");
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
  const hid = String(b.hid || "").replace(/[^a-z0-9]/gi, "").slice(0, 16);
  if (hid.length < 4) return res.status(400).json({ error: "bad" });
  const kk = "dk:hk:" + hid, rk = "dk:hr:" + hid;
  try {
    if (b.op === "create") {
      const tk = String(b.tk || "");
      if (tk.length < 12) return res.status(400).json({ error: "bad" });
      const cur = await cmd("GET", kk);
      if (cur && cur !== sha(tk)) return res.status(409).json({ error: "taken" });
      await cmd("SET", kk, sha(tk), "EX", KEEP);
      return res.status(200).json({ ok: true });
    }
    const cur = await cmd("GET", kk);
    if (!cur) return res.status(404).json({ error: "none" });
    if (b.op === "submit") {
      const sid = String(b.sid || "").replace(/[^a-z0-9]/gi, "").slice(0, 12);
      if (!sid) return res.status(400).json({ error: "bad" });
      const o = { sid, n: String(b.n || "Öğrenci").slice(0, 20), av: String(b.av || "🙂").slice(0, 4),
        done: (Array.isArray(b.done) ? b.done : []).slice(0, 30).map(x => String(x).slice(0, 80)), t: String(b.t || "").slice(0, 10) };
      const n = await cmd("HLEN", rk);
      if (n >= 200) return res.status(429).json({ error: "full" });
      await cmd("HSET", rk, sid, JSON.stringify(o));
      await cmd("EXPIRE", rk, KEEP);
      return res.status(200).json({ ok: true });
    }
    if (b.op === "list") {
      if (sha(String(b.tk || "")) !== cur) return res.status(403).json({ error: "key" });
      const arr = (await cmd("HGETALL", rk)) || [];
      const list = [];
      for (let i = 1; i < arr.length; i += 2) { try { list.push(JSON.parse(arr[i])); } catch (e) {} }
      return res.status(200).json({ list });
    }
    return res.status(400).json({ error: "op" });
  } catch (e) {
    return res.status(502).json({ error: "db" });
  }
};
