// Ders Kütüphanesi – Uygulama kapalıyken hatırlatma bildirimi (Vercel sunucu fonksiyonu)
// Web Push kullanır; iPhone'da site Ana Ekran'a eklenmişse çalışır (iOS 16.4+).
// Yalnızca tarayıcının verdiği anonim bildirim adresi ve seçilen günler saklanır; ad ya da e-posta yoktur.
// İmza anahtarı ilk kullanımda üretilip veritabanında tutulur. vercel.json'daki zamanlayıcı her gün
// Türkiye saatiyle 19.00-20.00 arasında /api/push?op=gonder adresini çağırır; günde yalnızca bir kez gönderilir.
const crypto = require("crypto");
const URL_ = process.env.S_KV_REST_API_URL || process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOK = process.env.S_KV_REST_API_TOKEN || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const SITE = "https://derskutuphanesi.vercel.app", SUBS = "dk:push:subs", MAX = 5000;
const LIMIT = new Map();
async function cmd(...args) {
  const r = await fetch(URL_, { method: "POST", headers: { Authorization: "Bearer " + TOK, "Content-Type": "application/json" }, body: JSON.stringify(args) });
  if (!r.ok) throw new Error("db " + r.status + " " + args[0] + " " + (await r.text()).slice(0, 200));
  return (await r.json()).result;
}
const sha = x => crypto.createHash("sha256").update(String(x)).digest("hex");
const b64 = x => Buffer.from(x).toString("base64url");
// Sadece bilinen bildirim sunucularına istek atılır
function hostOk(u) {
  try {
    const x = new URL(u);
    return x.protocol === "https:" && !x.port && !x.username && u.length < 1000 &&
      (x.hostname === "fcm.googleapis.com" || x.hostname === "updates.push.services.mozilla.com" || x.hostname === "web.push.apple.com" || x.hostname.endsWith(".push.apple.com") || x.hostname.endsWith(".notify.windows.com"));
  } catch (e) { return false; }
}
async function vapid() {
  let v = await cmd("GET", "dk:push:vapid");
  if (!v) {
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    await cmd("SET", "dk:push:vapid", JSON.stringify(privateKey.export({ format: "jwk" })), "NX");
    v = await cmd("GET", "dk:push:vapid");
  }
  const jwk = JSON.parse(v);
  return { key: crypto.createPrivateKey({ key: jwk, format: "jwk" }), pub: b64(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")])) };
}
async function send(ep, v) {
  const body = b64(JSON.stringify({ typ: "JWT", alg: "ES256" })) + "." + b64(JSON.stringify({ aud: new URL(ep).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: SITE }));
  const sig = crypto.sign("sha256", Buffer.from(body), { key: v.key, dsaEncoding: "ieee-p1363" });
  const r = await fetch(ep, { method: "POST", redirect: "manual", headers: { Authorization: `vapid t=${body}.${b64(sig)}, k=${v.pub}`, TTL: "10800", Urgency: "normal", "Content-Length": "0" } });
  return r.status;
}
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!URL_ || !TOK) return res.status(503).json({ error: "not-configured" });
  try {
    if (req.method === "GET") {
      const op = new URL(req.url, SITE).searchParams.get("op");
      if (op !== "gonder") return res.status(200).json({ key: (await vapid()).pub });
      const tr = new Date(Date.now() + 3 * 3600e3), gun = tr.toISOString().slice(0, 10), di = (tr.getUTCDay() + 6) % 7;
      if (tr.getUTCHours() < 19 || tr.getUTCHours() > 21) return res.status(200).json({ ok: true, durum: "saat-degil" });
      if (!(await cmd("SET", "dk:push:gun:" + gun, "1", "NX", "EX", 172800))) return res.status(200).json({ ok: true, durum: "gonderildi" });
      const v = await vapid(), arr = (await cmd("HGETALL", SUBS)) || [], list = [];
      for (let i = 0; i < arr.length; i += 2) { try { const s = JSON.parse(arr[i + 1]); if (s.d.includes(di) && hostOk(s.e)) list.push([arr[i], s.e]); } catch (e) {} }
      let ok = 0; const dead = [];
      for (let i = 0; i < list.length; i += 50) await Promise.all(list.slice(i, i + 50).map(async ([id, ep]) => {
        try { const st = await send(ep, v); if (st >= 200 && st < 300) ok++; else if (st === 404 || st === 410) dead.push(id); } catch (e) {}
      }));
      if (dead.length) await cmd("HDEL", SUBS, ...dead);
      console.log("push", gun, "toplam", list.length, "giden", ok, "silinen", dead.length);
      return res.status(200).json({ ok: true });
    }
    if (req.method !== "POST") return res.status(405).json({ error: "method" });
    const ip = String(req.headers["x-forwarded-for"] || "x").split(",")[0].trim();
    const now = Date.now(), r = LIMIT.get(ip) || { n: 0, t: now };
    if (now - r.t > 3600e3) { r.n = 0; r.t = now; }
    r.n++; LIMIT.set(ip, r);
    if (r.n > 30) return res.status(429).json({ error: "limit" });
    let b = req.body;
    if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = {}; } }
    b = b || {};
    const e = String(b.e || "");
    if (!hostOk(e)) return res.status(400).json({ error: "bad" });
    const id = sha(e);
    if (b.op === "ac") {
      const d = [...new Set((Array.isArray(b.d) ? b.d : []).map(Number).filter(x => x >= 0 && x <= 6 && Number.isInteger(x)))];
      if (!(await cmd("HEXISTS", SUBS, id)) && (await cmd("HLEN", SUBS)) >= MAX) return res.status(429).json({ error: "full" });
      await cmd("HSET", SUBS, id, JSON.stringify({ e, d: d.length ? d : [0, 1, 2, 3, 4, 5, 6] }));
      return res.status(200).json({ ok: true });
    }
    if (b.op === "kapat") { await cmd("HDEL", SUBS, id); return res.status(200).json({ ok: true }); }
    if (b.op === "dene") {
      if (!(await cmd("HEXISTS", SUBS, id))) return res.status(404).json({ error: "none" });
      const st = await send(e, await vapid());
      if (st === 404 || st === 410) await cmd("HDEL", SUBS, id);
      return res.status(st >= 200 && st < 300 ? 200 : 502).json({ ok: st >= 200 && st < 300, st });
    }
    return res.status(400).json({ error: "op" });
  } catch (e) {
    console.error("push hata", e && e.message, (e && e.cause && e.cause.code) || "");
    return res.status(502).json({ error: "db" });
  }
};
