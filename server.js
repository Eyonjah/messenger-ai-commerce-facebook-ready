require("dotenv").config();
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { query } = require("./db");
const { answerWithGemini } = require("./gemini");
const { sendText } = require("./messenger");
const { listProducts, addToCart, getCart, createPendingOrder, markOrderPaid } = require("./commerce");

const app = express();
app.use(express.json({
  limit: "2mb",
  verify: (req, res, buf) => { req.rawBody = Buffer.from(buf); }
}));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

function adminOnly(req, res, next) {
  const token = req.headers["x-admin-token"] || req.query.token;
  if (!process.env.ADMIN_TOKEN || token !== process.env.ADMIN_TOKEN) return res.status(401).json({ error: "Unauthorized" });
  next();
}
async function setConversation(psid, values = {}) {
  await query(
    `INSERT INTO conversations (psid,handover,state) VALUES (?,?,?)
     ON DUPLICATE KEY UPDATE handover=VALUES(handover),state=VALUES(state)`,
    [psid, values.handover ? 1 : 0, values.state || "chat"]
  );
}
async function getConversation(psid) {
  const rows = await query("SELECT * FROM conversations WHERE psid=?", [psid]);
  return rows[0] || { handover: 0, state: "chat" };
}
async function handleMessage(psid, text) {
  const message = (text || "").trim();
  const lower = message.toLowerCase();
  await query("INSERT INTO customers (psid) VALUES (?) ON DUPLICATE KEY UPDATE updated_at=CURRENT_TIMESTAMP", [psid]);
  const convo = await getConversation(psid);

  if (lower === "bot" || lower === "reprendre") {
    await setConversation(psid, { handover: false });
    return "Niverina mandray anao ny assistant automatique. Inona no tadiavinao?";
  }
  if (convo.handover) return "Efa voaray ny hafatrao. Mbola eo am-pelatanan'ny mpitantana ny resaka; hamaly anao izy.";
  if (/\b(olona|admin|responsable|tomponandraikitra|human)\b/.test(lower)) {
    await setConversation(psid, { handover: true });
    return "Eny ary, ampitako amin'ny mpitantana ny resakao. Hiato aloha ny valin'ny bot. Manorata hoe BOT raha te hiverina amin'ny automatique.";
  }

  const addMatch = lower.match(/^(?:ajouter|add|ampio)\s+(\d+)\s+(\d+)$/);
  if (addMatch) {
    try {
      const name = await addToCart(psid, Number(addMatch[1]), Number(addMatch[2]));
      return `${name} nampidirina tao anaty panier. Soraty hoe PANIER raha hijery ny panier.`;
    } catch (e) { return e.message; }
  }
  if (["panier", "cart", "pannier"].includes(lower)) {
    const items = await getCart(psid);
    if (!items.length) return "Mbola foana ny panier-nao.";
    const lines = items.map(i => `• ${i.name} x${i.quantity} — ${(Number(i.price_display)*i.quantity).toLocaleString("fr-FR")} Ar`);
    const total = items.reduce((s,i)=>s+Number(i.price_display)*i.quantity,0);
    return `Ity ny panier-nao:\n${lines.join("\n")}\nSous-total: ${total.toLocaleString("fr-FR")} Ar\n\nMba hamoronana commande dia soraty: COMMANDE livraison [quartier] [frais]\nNa: COMMANDE pickup`;
  }
  if (lower.startsWith("commande pickup")) {
    try {
      const order = await createPendingOrder(psid, "pickup");
      return `Voaray ny commande ${order.code}.\nTotal: ${order.total.toLocaleString("fr-FR")} Ar.\nStatut: EN ATTENTE DE PAIEMENT. Tsy mbola misy paiement automatique eto.`;
    } catch (e) { return e.message; }
  }
  const deliveryMatch = message.match(/^commande\s+livraison\s+(.+?)\s+(\d+(?:[.,]\d+)?)\s*$/i);
  if (deliveryMatch) {
    try {
      const order = await createPendingOrder(psid, "delivery", deliveryMatch[1], Number(deliveryMatch[2].replace(",", ".")));
      return `Voaray ny commande ${order.code}.\nFrais livraison: ${order.fee.toLocaleString("fr-FR")} Ar.\nTotal: ${order.total.toLocaleString("fr-FR")} Ar.\nStatut: EN ATTENTE DE PAIEMENT. Tsy mbola misy paiement automatique eto.`;
    } catch (e) { return e.message; }
  }
  if (["produit", "produits", "catalogue", "catalog", "entana", "article"].includes(lower)) {
    const products = await listProducts();
    if (!products.length) return "Mbola tsy misy entana disponible ao amin'ny catalogue.";
    return "Ireto ny entana misy:\n" + products.map(p => `#${p.id} ${p.name} — ${Number(p.price_display).toLocaleString("fr-FR")} Ar (stock: ${p.stock})${p.product_url ? "\n"+p.product_url : ""}`).join("\n\n") +
      "\n\nRaha hanampy ao anaty panier: ajouter [ID] [isa].";
  }

  const productRows = await listProducts();
  return answerWithGemini({ message, products: productRows });
}


// Android SMS Forwarder webhook. Configure its X-Signature HMAC-SHA256 option.
app.post("/api/sms/incoming", async (req, res) => {
  try {
    const secret = process.env.SMS_WEBHOOK_SECRET;
    const signature = req.get("X-Signature") || "";
    if (!secret) return res.status(503).json({ error: "SMS webhook secret is not configured." });
    if (!req.rawBody || !signature) return res.status(401).json({ error: "Missing signed request." });
    const expected = crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");
    const a = Buffer.from(signature, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: "Invalid SMS signature." });
    }

    const { from, text, sentStamp, receivedStamp, sim } = req.body || {};
    if (typeof text !== "string" || !text.trim()) return res.status(400).json({ error: "SMS text is required." });

    const normalized = JSON.stringify({
      from: String(from || ""),
      text: text.trim(),
      sentStamp: sentStamp == null ? null : String(sentStamp),
      receivedStamp: receivedStamp == null ? null : String(receivedStamp),
      sim: String(sim || "")
    });
    const fingerprint = crypto.createHash("sha256").update(normalized).digest("hex");
    const saved = await query(
      `INSERT IGNORE INTO payment_sms
       (sender,message_text,sent_stamp,received_stamp,sim_slot,fingerprint)
       VALUES (?,?,?,?,?,?)`,
      [String(from || ""), text.trim(), sentStamp || null, receivedStamp || null, String(sim || ""), fingerprint]
    );
    res.status(202).json({ ok: true, received: true, duplicate: saved.affectedRows === 0, note: "Saved for admin review; payment is not auto-confirmed." });
  } catch (e) {
    console.error("SMS webhook error:", e);
    res.status(500).json({ error: "Could not save incoming SMS." });
  }
});

app.get("/api/payment-sms", adminOnly, async (req, res) => {
  res.json(await query(
    "SELECT id,sender,message_text,sent_stamp,received_stamp,sim_slot,review_status,linked_order_code,received_at FROM payment_sms ORDER BY received_at DESC LIMIT 100"
  ));
});

app.post("/api/payment-sms/:id/confirm", adminOnly, async (req, res) => {
  const { orderCode } = req.body || {};
  if (!orderCode) return res.status(400).json({ error: "orderCode is required." });
  const rows = await query("SELECT * FROM payment_sms WHERE id=?", [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: "SMS not found." });
  const sms = rows[0];
  if (sms.review_status === "linked") return res.status(409).json({ error: "SMS already linked to an order." });
  // Human must verify the transaction in the operator's official app/account first.
  const result = await markOrderPaid(orderCode);
  await query(
    "UPDATE payment_sms SET review_status='linked',linked_order_code=? WHERE id=?",
    [orderCode, req.params.id]
  );
  res.json({ ok: true, ...result, note: "Admin-confirmed only. Verify the real transaction in the operator account before using this action." });
});

// Facebook group management and AI-assisted ad campaign drafting.
app.get("/api/groups", adminOnly, async (req, res) => {
  res.json(await query("SELECT * FROM facebook_groups ORDER BY name"));
});
app.post("/api/groups", adminOnly, async (req, res) => {
  const { name, group_url, category="Général", notes="" } = req.body || {};
  if (!name || !group_url) return res.status(400).json({ error: "Anaran'ny groupe sy lien ilaina." });
  const result = await query("INSERT INTO facebook_groups (name,group_url,category,notes) VALUES (?,?,?,?)", [name,group_url,category,notes]);
  res.json({ ok: true, id: result.insertId });
});
app.delete("/api/groups/:id", adminOnly, async (req, res) => {
  await query("DELETE FROM facebook_groups WHERE id=?", [req.params.id]);
  res.json({ ok: true });
});
app.post("/api/campaigns/generate", adminOnly, async (req, res) => {
  try {
    const { productId, tone="manintona", language="Malagasy" } = req.body || {};
    const rows = await query("SELECT * FROM products WHERE id=? AND is_active=1", [productId]);
    if (!rows.length) return res.status(404).json({ error: "Produit tsy hita na tsy actif." });
    const product = rows[0];
    const { GoogleGenAI } = require("@google/genai");
    if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: "GEMINI_API_KEY tsy voa-configurer." });
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const prompt = `Manorata publicité Facebook amin'ny ${language}, ton ${tone}. Produit: ${product.name}. Description: ${product.description || "tsy misy"}. Prix exact: ${Number(product.price_display).toLocaleString("fr-FR")} Ar. Stock: ${product.stock}. Mamoròna titre fohy, texte mazava misy appel à l'action, ary hashtags. Aza mamorona remise, livraison gratuite, garantie na tolotra tsy voalaza. Asehoy mazava ny prix. Valio JSON: {"title":"...","copy":"...","hashtags":"..."}.`;
    const result = await ai.models.generateContent({ model: process.env.GEMINI_MODEL || "gemini-2.5-flash", contents: prompt });
    let raw = result.text || "";
    raw = raw.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
    const data = JSON.parse(raw);
    res.json(data);
  } catch (e) { console.error("Campaign generation:", e); res.status(500).json({ error: "Tsy nahomby ny famoronana publicité IA. Andramo indray." }); }
});
app.post("/api/campaigns", adminOnly, async (req, res) => {
  const { productId, title, copy_text, hashtags="", target_mode="all", groupIds=[] } = req.body || {};
  if (!productId || !title || !copy_text) return res.status(400).json({ error: "Produit, titre ary texte ilaina." });
  if (!['all','selected'].includes(target_mode)) return res.status(400).json({ error: "target_mode invalid." });
  if (target_mode === 'selected' && !groupIds.length) return res.status(400).json({ error: "Misafidiana groupe iray farafahakeliny." });
  const result = await query("INSERT INTO ad_campaigns (product_id,title,copy_text,hashtags,target_mode,status) VALUES (?,?,?,?,?,'ready')", [productId,title,copy_text,hashtags,target_mode]);
  if (target_mode === 'selected') for (const id of groupIds) await query("INSERT IGNORE INTO ad_campaign_groups (campaign_id,group_id) VALUES (?,?)", [result.insertId,id]);
  res.json({ ok: true, id: result.insertId, note: "Publicité voatahiry. Ny publication ao amin'ny groupes dia atao manual amin'ny Facebook." });
});
app.get("/api/campaigns", adminOnly, async (req, res) => {
  const campaigns = await query(`SELECT c.*,p.name AS product_name FROM ad_campaigns c JOIN products p ON p.id=c.product_id ORDER BY c.id DESC LIMIT 100`);
  for (const c of campaigns) c.groups = c.target_mode === "all" ? await query("SELECT id,name,group_url FROM facebook_groups WHERE is_active=1 ORDER BY name") : await query(`SELECT g.id,g.name,g.group_url FROM ad_campaign_groups x JOIN facebook_groups g ON g.id=x.group_id WHERE x.campaign_id=?`, [c.id]);
  res.json(campaigns);
});

app.get("/health", async (req, res) => {
  try { await query("SELECT 1"); res.json({ ok: true, database: "connected", geminiConfigured: Boolean(process.env.GEMINI_API_KEY), messengerConfigured: Boolean(process.env.PAGE_ACCESS_TOKEN) }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === process.env.VERIFY_TOKEN) return res.status(200).send(challenge);
  return res.sendStatus(403);
});

app.post("/webhook", async (req, res) => {
  // Acknowledge quickly; process events asynchronously.
  res.sendStatus(200);
  try {
    for (const entry of (req.body.entry || [])) {
      for (const event of (entry.messaging || [])) {
        const psid = event.sender && event.sender.id;
        const text = event.message && event.message.text;
        if (!psid || !text || event.message.is_echo) continue;
        const reply = await handleMessage(psid, text);
        await sendText(psid, reply);
      }
    }
  } catch (e) { console.error("Webhook processing error:", e); }
});

app.get("/api/products", adminOnly, async (req, res) => {
  res.json(await query("SELECT * FROM products ORDER BY id DESC"));
});
app.post("/api/products", adminOnly, async (req, res) => {
  const { name, description="", image_url="", product_url="", facebook_post_id="", price_display, price_minimum=0, stock=0 } = req.body;
  if (!name || Number(price_display) < 0 || Number(stock) < 0) return res.status(400).json({ error: "name, price_display ary stock valid ilaina." });
  const result = await query(
    "INSERT INTO products (name,description,image_url,product_url,facebook_post_id,price_display,price_minimum,stock) VALUES (?,?,?,?,?,?,?,?)",
    [name,description,image_url,product_url,facebook_post_id,price_display,price_minimum,stock]
  );
  res.json({ ok: true, id: result.insertId });
});
app.put("/api/products/:id", adminOnly, async (req, res) => {
  const fields = ["name","description","image_url","product_url","facebook_post_id","price_display","price_minimum","stock","is_active"];
  const updates = fields.filter(k => req.body[k] !== undefined);
  if (!updates.length) return res.status(400).json({ error: "Tsy misy zavatra hovaina." });
  await query(`UPDATE products SET ${updates.map(k => `${k}=?`).join(",")} WHERE id=?`, [...updates.map(k=>req.body[k]), req.params.id]);
  res.json({ ok: true });
});
app.delete("/api/products/:id", adminOnly, async (req, res) => {
  await query("UPDATE products SET is_active=0 WHERE id=?", [req.params.id]);
  res.json({ ok: true });
});
app.get("/api/orders", adminOnly, async (req, res) => {
  res.json(await query("SELECT * FROM orders ORDER BY created_at DESC LIMIT 100"));
});
app.post("/api/orders/:code/mark-paid", adminOnly, async (req, res) => {
  const result = await markOrderPaid(req.params.code);
  const deletionResults = [];
  for (const item of result.zeroStockPosts) {
    try {
      if (!process.env.PAGE_ACCESS_TOKEN) throw new Error("PAGE_ACCESS_TOKEN missing");
      const version = process.env.META_GRAPH_VERSION || "v23.0";
      const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(item.postId)}?access_token=${encodeURIComponent(process.env.PAGE_ACCESS_TOKEN)}`, { method: "DELETE" });
      const data = await response.json();
      deletionResults.push({ postId: item.postId, deleted: response.ok, data });
    } catch (e) { deletionResults.push({ postId: item.postId, deleted: false, error: e.message }); }
  }
  res.json({ ok: true, ...result, deletionResults, note: "Admin confirmation only; no payment API is connected." });
});
app.post("/api/handover/:psid", adminOnly, async (req, res) => {
  await setConversation(req.params.psid, { handover: true });
  res.json({ ok: true });
});
app.post("/api/resume/:psid", adminOnly, async (req, res) => {
  await setConversation(req.params.psid, { handover: false });
  res.json({ ok: true });
});
app.post("/api/test-message", adminOnly, async (req, res) => {
  const { psid, message } = req.body;
  if (!psid || !message) return res.status(400).json({ error: "psid sy message ilaina." });
  const reply = await handleMessage(psid, message);
  res.json({ reply });
});

const port = Number(process.env.PORT || 3000);
if (require.main === module) {
  app.listen(port, () => console.log(`Commerce bot running on http://localhost:${port}`));
}
module.exports = app;
