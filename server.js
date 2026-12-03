require("dotenv").config();
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { query } = require("./db");
const { answerWithGemini, generateTextWithFallback } = require("./gemini");
const { sendText, setupMessengerProfile } = require("./messenger");
const { handleMessengerEvent } = require("./bot-flow");
const { listProducts, addToCart, getCart, createPendingOrder, markOrderPaid, getProductVariants, saveProductVariants } = require("./commerce");
const multer = require("multer");
const { cloudReady, uploadBuffer, generatePoster, cleanupExpiredPosters } = require("./poster");
const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 }, fileFilter: (req, file, cb) => cb(null, ["image/jpeg","image/png","image/webp"].includes(file.mimetype)) });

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
    const prompt = `Manorata publicité Facebook amin'ny ${language}, ton ${tone}. Produit: ${product.name}. Description: ${product.description || "tsy misy"}. Prix exact: ${Number(product.price_display).toLocaleString("fr-FR")} Ar. Stock: ${product.stock}. Mamoròna titre fohy, texte mazava misy appel à l'action, ary hashtags. Aza mamorona remise, livraison gratuite, garantie na tolotra tsy voalaza. Asehoy mazava ny prix. Valio JSON: {"title":"...","copy":"...","hashtags":"..."}.`;
    const rawText = await generateTextWithFallback(prompt);
    let raw = rawText || "";
    raw = raw.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
    const data = JSON.parse(raw);
    res.json(data);
  } catch (e) { console.error("Campaign generation:", e); res.status(500).json({ error: "Tsy nahomby ny famoronana publicité IA. Andramo indray." }); }
});
app.post("/api/campaigns", adminOnly, async (req, res) => {
  const { productId, title, copy_text, hashtags="", target_mode="all", groupIds=[] } = req.body || {};
  if (!productId || !title || !copy_text) return res.status(400).json({ error: "Produit, titre ary texte ilaina." });
  const productRows = await query("SELECT id,image_url FROM products WHERE id=? AND is_active=1", [productId]);
  if (!productRows.length) return res.status(404).json({ error: "Produit tsy hita na tsy actif." });
  if (!productRows[0].image_url) return res.status(400).json({ error: "Tsy mbola manana sary ity produit ity. Ampidiro aloha ny sariny vao mitahiry publicité." });
  if (!['all','selected'].includes(target_mode)) return res.status(400).json({ error: "target_mode invalid." });
  if (target_mode === 'selected' && !groupIds.length) return res.status(400).json({ error: "Misafidiana groupe iray farafahakeliny." });
  const result = await query("INSERT INTO ad_campaigns (product_id,title,copy_text,hashtags,target_mode,status) VALUES (?,?,?,?,?,'ready')", [productId,title,copy_text,hashtags,target_mode]);
  if (target_mode === 'selected') for (const id of groupIds) await query("INSERT IGNORE INTO ad_campaign_groups (campaign_id,group_id) VALUES (?,?)", [result.insertId,id]);
  res.json({ ok: true, id: result.insertId, note: "Publicité voatahiry. Afaka avoaka automatique amin'ny Page rehefa voa-configurer ny Meta; ny Groupes kosa omanina ho publication manuelle." });
});
app.get("/api/campaigns", adminOnly, async (req, res) => {
  const campaigns = await query(`SELECT c.*,p.name AS product_name,COALESCE((SELECT pa.image_url FROM poster_assets pa WHERE pa.product_id=p.id AND pa.expires_at>CURRENT_TIMESTAMP ORDER BY pa.id DESC LIMIT 1),p.image_url) AS image_url FROM ad_campaigns c JOIN products p ON p.id=c.product_id ORDER BY c.id DESC LIMIT 100`);
  for (const c of campaigns) c.groups = c.target_mode === "all" ? await query("SELECT id,name,group_url FROM facebook_groups WHERE is_active=1 ORDER BY name") : await query(`SELECT g.id,g.name,g.group_url FROM ad_campaign_groups x JOIN facebook_groups g ON g.id=x.group_id WHERE x.campaign_id=?`, [c.id]);
  res.json(campaigns);
});

// Publish a saved campaign to the connected Facebook Page (not to Groups).
app.post("/api/campaigns/:id/publish-page", adminOnly, async (req, res) => {
  try {
    if (!process.env.PAGE_ACCESS_TOKEN) return res.status(503).json({ error: "PAGE_ACCESS_TOKEN mbola tsy napetraka ao amin'ny Render." });
    const rows = await query(`SELECT c.*,COALESCE((SELECT pa.image_url FROM poster_assets pa WHERE pa.product_id=p.id AND pa.expires_at>CURRENT_TIMESTAMP ORDER BY pa.id DESC LIMIT 1),p.image_url) AS image_url FROM ad_campaigns c JOIN products p ON p.id=c.product_id WHERE c.id=?`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Campagne tsy hita." });
    const campaign = rows[0];
    if (campaign.page_post_id) return res.status(409).json({ error: "Efa navoaka tao amin'ny Page ity campagne ity. Jereo aloha ny publication mba tsy hamerina post mitovy." });
    const version = process.env.META_GRAPH_VERSION || "v27.0";
    const pageId = process.env.META_PAGE_ID || "me";
    const message = [campaign.title, campaign.copy_text, campaign.hashtags || ""].filter(Boolean).join("\n\n");
    const endpoint = campaign.image_url ? `${pageId}/photos` : `${pageId}/feed`;
    const params = new URLSearchParams({ access_token: process.env.PAGE_ACCESS_TOKEN });
    if (campaign.image_url) {
      if (!/^https:\/\//i.test(campaign.image_url)) return res.status(400).json({ error: "Ny sarin'ny produit dia tsy maintsy URL HTTPS azon'i Facebook vakiana." });
      params.set("url", campaign.image_url);
      params.set("caption", message);
      params.set("published", "true");
    } else {
      params.set("message", message);
    }
    const response = await fetch(`https://graph.facebook.com/${version}/${endpoint}`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: params
    });
    const data = await response.json();
    if (!response.ok) {
      console.error("Meta Page publish error:", data);
      return res.status(502).json({ error: data.error?.message || "Tsy nahomby ny publication Facebook Page. Hamarino ny token sy permissions." });
    }
    await query("UPDATE ad_campaigns SET page_post_id=?,page_published_at=CURRENT_TIMESTAMP,status='published_page' WHERE id=?", [data.post_id || data.id || null, campaign.id]);
    res.json({ ok: true, postId: data.post_id || data.id, note: "Navoaka tao amin'ny Facebook Page." });
  } catch (e) {
    console.error("Page publish error:", e);
    res.status(500).json({ error: "Nisy olana nandritra ny publication Page." });
  }
});

app.get("/health", async (req, res) => {
  try { await query("SELECT 1"); res.json({ ok: true, database: "connected", groqConfigured: Boolean(process.env.GROQ_API_KEY), geminiFallbackConfigured: Boolean(process.env.GEMINI_API_KEY), messengerConfigured: Boolean(process.env.PAGE_ACCESS_TOKEN) }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

function verifyMetaSignature(req) {
  const secret = process.env.META_APP_SECRET;
  const header = req.get("X-Hub-Signature-256") || "";
  if (!secret || !req.rawBody || !header.startsWith("sha256=")) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");
  const a = Buffer.from(header, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === process.env.VERIFY_TOKEN) return res.status(200).send(challenge);
  return res.sendStatus(403);
});

app.post("/webhook", async (req, res) => {
  // Validate Meta's SHA-256 signature before trusting webhook events.
  if (!verifyMetaSignature(req)) return res.sendStatus(401);
  // Acknowledge quickly; process events asynchronously.
  res.sendStatus(200);
  try {
    for (const entry of (req.body.entry || [])) {
      for (const event of (entry.messaging || [])) {
        const psid = event.sender && event.sender.id;
        if (!psid || (event.message && event.message.is_echo) || (!event.message && !event.postback)) continue;
        await handleMessengerEvent(psid, event);
      }
    }
  } catch (e) { console.error("Webhook processing error:", e); }
});

// Upload product image from phone/computer to permanent Cloudinary storage.
app.post("/api/products/:id/image", adminOnly, imageUpload.single("image"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "Misafidiana sary JPEG, PNG na WEBP (max 10 MB)." });
    const products = await query("SELECT id FROM products WHERE id=?", [req.params.id]);
    if (!products.length) return res.status(404).json({ error: "Produit tsy hita." });
    const uploaded = await uploadBuffer(req.file.buffer, "messenger-commerce/products");
    await query("UPDATE products SET image_url=? WHERE id=?", [uploaded.secure_url, req.params.id]);
    res.json({ ok: true, image_url: uploaded.secure_url });
  } catch (e) { console.error("Product image upload:", e); res.status(500).json({ error: e.message || "Tsy nahomby ny upload sary." }); }
});

app.post("/api/posters/generate", adminOnly, async (req, res) => {
  try {
    if (!cloudReady()) return res.status(503).json({ error: "CLOUDINARY_URL tsy mbola napetraka ao amin’ny Render." });
    const products = await query("SELECT id,name,description,image_url,price_display FROM products WHERE id=? AND is_active=1", [req.body.productId]);
    if (!products.length) return res.status(404).json({ error: "Produit tsy hita na tsy actif." });
    await cleanupExpiredPosters();
    if (!products[0].image_url) return res.status(400).json({ error: "Tsy mbola manana sary ity produit ity. Ampidiro aloha ny sariny." });
    const poster = await generatePoster(products[0]);
    res.json({ ok: true, poster, note: "Affiche noforonina avy amin’ny sarin’ity produit ity. Ny affiche voatahiry dia ho voafafa rehefa afaka 30 andro; ny sary produit kosa mitoetra." });
  } catch (e) { console.error("Product poster creation:", e); res.status(500).json({ error: e.message || "Tsy nahomby ny famoronana affiche." }); }
});
app.get("/api/posters", adminOnly, async (req, res) => {
  try { await cleanupExpiredPosters(); res.json(await query("SELECT id,product_id,title,image_url,created_at,expires_at FROM poster_assets ORDER BY id DESC LIMIT 50")); }
  catch (e) { res.status(500).json({ error: "Tsy afaka naka ny historique affiche." }); }
});
app.delete("/api/posters/:id", adminOnly, async (req, res) => {
  try {
    const rows = await query("SELECT id,public_id FROM poster_assets WHERE id=?", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Affiche tsy hita." });
    const { v2: cloudinary } = require("cloudinary");
    cloudinary.config({ secure: true });
    await cloudinary.uploader.destroy(rows[0].public_id, { resource_type: "image", invalidate: true });
    await query("DELETE FROM poster_assets WHERE id=?", [req.params.id]);
    res.json({ ok: true });
  } catch (e) { console.error("Poster delete:", e); res.status(500).json({ error: "Tsy nahomby ny famafana affiche." }); }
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
  if (req.body.name !== undefined && !String(req.body.name).trim()) return res.status(400).json({ error: "Anaran'ny produit ilaina." });
  for (const key of ["price_display","price_minimum","stock"]) {
    if (req.body[key] !== undefined && (!Number.isFinite(Number(req.body[key])) || Number(req.body[key]) < 0 || (key === "stock" && !Number.isInteger(Number(req.body[key]))))) return res.status(400).json({ error: `Valeur ${key} tsy mety.` });
  }
  if (req.body.is_active !== undefined && ![0,1,false,true].includes(req.body.is_active)) return res.status(400).json({ error: "Statut produit tsy mety." });
  if (req.body.stock !== undefined) {
    const variants = await query("SELECT id FROM product_variants WHERE product_id=? LIMIT 1", [req.params.id]);
    if (variants.length) return res.status(400).json({ error: "Stock tantanan'ny variantes. Ampiasao ny bokotra Variantes fa aza ovaina eto ny stock total." });
  }
  const result = await query(`UPDATE products SET ${updates.map(k => `${k}=?`).join(",")} WHERE id=?`, [...updates.map(k=>k === "name" ? String(req.body[k]).trim() : req.body[k]), req.params.id]);
  const exists = await query("SELECT id FROM products WHERE id=?", [req.params.id]);
  if (!exists.length) return res.status(404).json({ error: "Produit tsy hita." });
  res.json({ ok: true });
});
app.delete("/api/products/:id", adminOnly, async (req, res) => {
  // Soft delete: preserve foreign-key links, carts, order history and campaign history.
  const exists = await query("SELECT id FROM products WHERE id=?", [req.params.id]);
  if (!exists.length) return res.status(404).json({ error: "Produit tsy hita." });
  await query("UPDATE products SET is_active=0 WHERE id=?", [req.params.id]);
  res.json({ ok: true, deleted: "deactivated", note: "Produit natao inactif; voatahiry ny commandes sy historique." });
});
// Product variant management: only combinations with positive stock are offered to customers.
app.get("/api/products/:id/variants", adminOnly, async (req, res) => {
  try { res.json(await getProductVariants(req.params.id)); }
  catch (e) { res.status(500).json({ error: e.message || "Tsy afaka naka variantes." }); }
});
app.put("/api/products/:id/variants", adminOnly, async (req, res) => {
  try { res.json({ ok: true, variants: await saveProductVariants(req.params.id, req.body.variants || []) }); }
  catch (e) { res.status(400).json({ error: e.message || "Tsy nahomby ny sauvegarde variantes." }); }
});

// Delivery rates used by Messenger checkout.
app.get("/api/delivery-rates", adminOnly, async (req, res) => {
  res.json(await query("SELECT * FROM delivery_rates ORDER BY area"));
});
app.post("/api/delivery-rates", adminOnly, async (req, res) => {
  const { area, fee } = req.body || {};
  if (!String(area || "").trim() || !Number.isFinite(Number(fee)) || Number(fee) < 0) return res.status(400).json({ error: "Faritra sy frais valid ilaina." });
  await query("INSERT INTO delivery_rates (area,fee,is_active) VALUES (?,?,1) ON DUPLICATE KEY UPDATE fee=VALUES(fee),is_active=1", [String(area).trim(), Number(fee)]);
  res.json({ ok: true });
});
app.delete("/api/delivery-rates/:id", adminOnly, async (req, res) => {
  await query("UPDATE delivery_rates SET is_active=0 WHERE id=?", [req.params.id]);
  res.json({ ok: true });
});

// Admin conversation inbox and reply endpoint; each admin reply refreshes the 15-minute handover timer.
app.get("/api/conversations", adminOnly, async (req, res) => {
  res.json(await query("SELECT psid,handover,state,handover_started_at,admin_last_activity_at,updated_at FROM conversations ORDER BY updated_at DESC LIMIT 100"));
});
app.post("/api/admin/reply/:psid", adminOnly, async (req, res) => {
  const message = String(req.body?.message || "").trim();
  if (!message) return res.status(400).json({ error: "Message ilaina." });
  await query("INSERT INTO conversations (psid,handover,state,handover_started_at,admin_last_activity_at) VALUES (?,1,'human',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP) ON DUPLICATE KEY UPDATE handover=1,state='human',admin_last_activity_at=CURRENT_TIMESTAMP", [req.params.psid]);
  await sendText(req.params.psid, message);
  res.json({ ok: true });
});
app.post("/api/messenger/setup-menu", adminOnly, async (req, res) => {
  try { const result = await setupMessengerProfile(); res.json({ ok: true, result, note: "Get Started sy Persistent Menu napetraka tao amin'ny Messenger Profile." }); }
  catch (e) { res.status(502).json({ error: e.message || "Tsy nahomby ny fanamboarana menu Meta." }); }
});

app.get("/api/orders", adminOnly, async (req, res) => {
  const orders = await query("SELECT * FROM orders ORDER BY created_at DESC LIMIT 100");
  for (const order of orders) {
    order.items = await query("SELECT product_name,quantity,unit_price,variant_id,variant_attributes FROM order_items WHERE order_id=? ORDER BY id", [order.id]);
    order.items = order.items.map(item => ({ ...item, attributes: item.variant_attributes ? (typeof item.variant_attributes === "string" ? JSON.parse(item.variant_attributes) : item.variant_attributes) : {} }));
  }
  res.json(orders);
});
app.post("/api/orders/:code/mark-paid", adminOnly, async (req, res) => {
  const result = await markOrderPaid(req.params.code);
  const deletionResults = [];
  for (const item of result.zeroStockPosts) {
    try {
      if (!process.env.PAGE_ACCESS_TOKEN) throw new Error("PAGE_ACCESS_TOKEN missing");
      const version = process.env.META_GRAPH_VERSION || "v27.0";
      const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(item.postId)}?access_token=${encodeURIComponent(process.env.PAGE_ACCESS_TOKEN)}`, { method: "DELETE" });
      const data = await response.json();
      deletionResults.push({ postId: item.postId, deleted: response.ok, data });
    } catch (e) { deletionResults.push({ postId: item.postId, deleted: false, error: e.message }); }
  }
  res.json({ ok: true, ...result, deletionResults, note: "Admin confirmation only; no payment API is connected." });
});
app.post("/api/handover/:psid", adminOnly, async (req, res) => {
  await query("INSERT INTO conversations (psid,handover,state,handover_started_at,admin_last_activity_at) VALUES (?,1,'human',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP) ON DUPLICATE KEY UPDATE handover=1,state='human',handover_started_at=CURRENT_TIMESTAMP,admin_last_activity_at=CURRENT_TIMESTAMP", [req.params.psid]);
  res.json({ ok: true });
});
app.post("/api/resume/:psid", adminOnly, async (req, res) => {
  await query("UPDATE conversations SET handover=0,state='chat',context_json=NULL,handover_started_at=NULL,admin_last_activity_at=NULL WHERE psid=?", [req.params.psid]);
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
  // Best-effort cleanup every 6 hours; expired posters are also cleaned on poster API calls.
  cleanupExpiredPosters().catch(e => console.error("Initial poster cleanup:", e.message));
  setInterval(() => cleanupExpiredPosters().catch(e => console.error("Scheduled poster cleanup:", e.message)), 6 * 60 * 60 * 1000).unref();
}
module.exports = app;
