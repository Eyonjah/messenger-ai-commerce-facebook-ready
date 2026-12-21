require("dotenv").config();
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { query } = require("./db");
const { answerWithGemini, generateTextWithFallback, extractProductInfoFromImage } = require("./gemini");
const { sendText, sendQuickReplies, setupMessengerProfile } = require("./messenger");
const { parseMVolaSMS } = require("./services/payment/mvola-parser");
const { autoMatchMVolaPayment } = require("./services/payment/auto-match");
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
  if (convo.handover) return null; // Human admin owns this conversation; keep the bot silent.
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


// Notify the buyer and personal admin only after the matcher has safely marked the order paid.
async function notifyAutoPaidOrder(autoMatch, parsedPayment = {}) {
  if (!autoMatch?.matched) return;
  try {
    await query(`INSERT INTO conversations (psid,handover,state,context_json) VALUES (?,0,'fulfillment_choice',?)
      ON DUPLICATE KEY UPDATE handover=0,state='fulfillment_choice',context_json=VALUES(context_json)`,
      [autoMatch.psid, JSON.stringify({ orderCode:autoMatch.orderCode })]);
    try {
      await sendText(autoMatch.psid, `Voamarina automatique ny paiement MVola ho an'ny commande ${autoMatch.orderCode}. Total voaray: ${autoMatch.total.toLocaleString("fr-FR")} Ar.`);
    } catch (messageError) { console.error("[MVOLA] Paid confirmation Messenger failed:", messageError.message); }
    try {
      await sendQuickReplies(autoMatch.psid, "Efa voaloa ny commande. Safidio azafady ny fomba handraisanao azy:", [
        { title:"🚚 Livraison", payload:"DELIVERY" },
        { title:"📍 Récupération / Pickup", payload:"PICKUP" }
      ]);
    } catch (choiceError) { console.error("[MVOLA] Fulfillment choice Messenger failed:", choiceError.message); }

    const adminPsid = process.env.ADMIN_MESSENGER_PSID;
    if (adminPsid) {
      try {
        const customerRows = await query(`SELECT o.order_code,o.total,c.full_name,c.phone
          FROM orders o LEFT JOIN customers c ON c.psid=o.psid
          WHERE o.order_code=? AND o.psid=? AND o.status='paid' LIMIT 1`, [autoMatch.orderCode, autoMatch.psid]);
        const customer = customerRows[0] || {};
        await sendText(adminPsid, `✅ PAIEMENT MVOLA CONFIRMÉ AUTOMATIQUEMENT\nCommande: ${autoMatch.orderCode}\nClient: ${customer.full_name || '-'}\nTéléphone: ${customer.phone || '-'}\nMontant reçu: ${Number(autoMatch.total || customer.total || 0).toLocaleString("fr-FR")} Ar\nRéférence: ${parsedPayment.reference || '-'}\nFanamarihana: voamarina tamin'ny SMS MVola tena voaray. Jereo ao amin'ny Dashboard ny antsipiriany.`);
      } catch (adminError) { console.error("[MVOLA] Personal admin payment notification failed:", adminError.message); }
    }
  } catch (notifyError) { console.error("[MVOLA] Post-payment notification failed:", notifyError.message); }
}

// Android SMS Forwarder webhook. Configure X-Signature HMAC-SHA256 in the app.
app.post("/api/sms/incoming", async (req, res) => {
  try {
    const secret = process.env.SMS_WEBHOOK_SECRET;
    if (secret) {
      const signature = String(req.get("X-Signature") || req.get("X-Hub-Signature-256") || "").replace(/^sha256=/i, "");
      const expected = crypto.createHmac("sha256", secret).update(req.rawBody || Buffer.alloc(0)).digest("hex");
      const actualBuffer = Buffer.from(signature, "hex");
      const expectedBuffer = Buffer.from(expected, "hex");
      if (!signature || actualBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(actualBuffer, expectedBuffer)) {
        return res.status(401).json({ error: "Invalid SMS webhook signature." });
      }
    }
    const { from, text, sentStamp, receivedStamp, sim } = req.body || {};
    if (typeof text !== "string" || !text.trim()) return res.status(400).json({ error: "SMS text is required." });
    const parsedPayment = parseMVolaSMS(text.trim());
    const normalized = JSON.stringify({ from:String(from||""), text:text.trim(), parsedPayment,
      sentStamp:sentStamp==null?null:String(sentStamp), receivedStamp:receivedStamp==null?null:String(receivedStamp), sim:String(sim||"") });
    const fingerprint = crypto.createHash("sha256").update(normalized).digest("hex");
    const saved = await query(`INSERT IGNORE INTO payment_sms
      (sender,message_text,sent_stamp,received_stamp,sim_slot,fingerprint,transaction_reference,parsed_json)
      VALUES (?,?,?,?,?,?,?,?)`,
      [String(from||""),text.trim(),sentStamp||null,receivedStamp||null,String(sim||""),fingerprint,
        parsedPayment.reference || null,JSON.stringify(parsedPayment)]);

    // A retried webhook with the same fingerprint must still get another matching attempt.
    // This is safe because autoMatchMVolaPayment enforces one-time SMS use and exact payment checks.
    let smsId = saved.affectedRows ? saved.insertId : null;
    let duplicate = !saved.affectedRows;
    if (duplicate) {
      const existing = await query("SELECT id,review_status,linked_order_code FROM payment_sms WHERE fingerprint=? LIMIT 1", [fingerprint]);
      if (!existing.length) return res.status(200).json({ ok:true, received:true, duplicate:true, autoMatch:{ matched:false, reason:"duplicate_row_not_found" } });
      smsId = existing[0].id;
      if (existing[0].linked_order_code || !["new","reviewed"].includes(existing[0].review_status)) {
        return res.status(200).json({ ok:true, received:true, duplicate:true, autoMatch:{ matched:false, reason:"sms_already_processed" } });
      }
    }

    let autoMatch = { matched:false, reason:"not_a_complete_mvola_sms" };
    if (parsedPayment.amount && parsedPayment.sender_phone && parsedPayment.reference) {
      autoMatch = await autoMatchMVolaPayment(smsId, parsedPayment);
    }
    console.log("[MVOLA SMS MATCH]", {
      smsId, duplicate, amount:parsedPayment.amount ?? null,
      reference:parsedPayment.reference || null,
      senderPhoneDetected:Boolean(parsedPayment.sender_phone),
      matched:Boolean(autoMatch.matched), reason:autoMatch.reason || null,
      fieldChecks:autoMatch.fieldChecks || null,
      orderCode:autoMatch.orderCode || null
    });
    await notifyAutoPaidOrder(autoMatch, parsedPayment);
    res.status(202).json({ ok:true, received:true, duplicate, payment:parsedPayment, autoMatch });
  } catch (e) {
    console.error("[MVOLA SMS WEBHOOK ERROR]", e);
    res.status(500).json({ error:"Could not save or match incoming SMS." });
  }
});

app.get("/api/payment-sms", adminOnly, async (req, res) => {
  res.json(await query(
    "SELECT id,sender,message_text,sent_stamp,received_stamp,sim_slot,transaction_reference,review_status,linked_order_code,received_at FROM payment_sms ORDER BY received_at DESC LIMIT 100"
  ));
});

app.post("/api/payment-sms/:id/manual-confirm", adminOnly, async (req, res) => {
  try {
    const orderCode = String(req.body?.orderCode || '').trim();
    if (!orderCode) return res.status(400).json({ error: "Order code ilaina." });
    const smsRows = await query("SELECT id,transaction_reference,parsed_json,review_status,linked_order_code FROM payment_sms WHERE id=? LIMIT 1", [req.params.id]);
    if (!smsRows.length) return res.status(404).json({ error: "SMS tsy hita." });
    const sms = smsRows[0];
    if (sms.linked_order_code || !['new','reviewed'].includes(sms.review_status)) {
      return res.status(409).json({ error: "Efa nampiasaina na efa voamarina io SMS io." });
    }
    let parsed = sms.parsed_json;
    try { if (typeof parsed === 'string') parsed = JSON.parse(parsed); } catch { parsed = null; }
    const amount = Number(parsed?.amount);
    const reference = String(sms.transaction_reference || parsed?.reference || '').trim().toUpperCase();
    if (!Number.isSafeInteger(amount) || amount <= 0 || !reference) {
      return res.status(422).json({ error: "Tsy ampy ny montant na référence ao amin'ny SMS. Tsy azo confirmerna." });
    }
    const orders = await query("SELECT order_code,psid,total,status FROM orders WHERE order_code=? LIMIT 1", [orderCode]);
    if (!orders.length) return res.status(404).json({ error: "Commande tsy hita." });
    const order = orders[0];
    if (order.status !== 'pending_payment') return res.status(409).json({ error: `Tsy miandry paiement intsony ity commande ity: ${order.status}.` });
    if (Math.round(Number(order.total)) !== amount) {
      return res.status(422).json({ error: "Tsy mitovy ny montant SMS sy totalin'ny commande. Tsy azo confirmerna." });
    }
    const proofs = await query("SELECT extracted_reference FROM payment_evidence WHERE order_code=? AND psid=? LIMIT 1", [orderCode, order.psid]);
    if (!proofs.length) return res.status(422).json({ error: "Tsy mbola misy porofo nalefan'ny client ho an'ity commande ity." });

    // Admin explicitly confirms only after checking the real MVola account/transaction.
    const claim = await query(`UPDATE payment_sms SET review_status='linked',linked_order_code=?,
      transaction_reference=COALESCE(transaction_reference,?),parsed_json=?
      WHERE id=? AND review_status IN ('new','reviewed') AND linked_order_code IS NULL`,
      [orderCode, reference, JSON.stringify(parsed), req.params.id]);
    if (!claim.affectedRows) return res.status(409).json({ error: "Nisy admin na processus hafa efa nampiasa io SMS io." });
    try {
      await markOrderPaid(orderCode);
      await query("UPDATE payment_evidence SET review_status='matched' WHERE order_code=? AND psid=? AND review_status='awaiting_sms'", [orderCode, order.psid]);
    } catch (error) {
      await query("UPDATE payment_sms SET review_status='new',linked_order_code=NULL WHERE id=? AND linked_order_code=? AND review_status='linked'", [req.params.id, orderCode]);
      throw error;
    }
    await query(`INSERT INTO conversations (psid,handover,state,context_json) VALUES (?,0,'fulfillment_choice',?)
      ON DUPLICATE KEY UPDATE handover=0,state='fulfillment_choice',context_json=VALUES(context_json)`,
      [order.psid, JSON.stringify({ orderCode })]);
    try {
      await sendText(order.psid, `Voamarina MANUELLEMENT ny paiement MVola ho an'ny commande ${orderCode}. Total: ${amount.toLocaleString('fr-FR')} Ar.`);
      await sendQuickReplies(order.psid, "Efa voaloa ny commande. Safidio ny fomba handraisanao azy:", [
        { title: "🚚 Livraison", payload: "DELIVERY" },
        { title: "📍 Récupération", payload: "PICKUP" }
      ]);
    } catch (messageError) { console.error("[MANUAL PAYMENT] Customer notification failed:", messageError); }
    return res.json({ ok: true, orderCode, smsId: Number(req.params.id), reference, amount, note: "Paiement confirmé manuellement par admin." });
  } catch (error) {
    console.error("[MANUAL PAYMENT CONFIRM]", error);
    return res.status(500).json({ error: error.message || "Tsy nahomby ny confirmation manuelle." });
  }
});
app.post("/api/payment-sms/:id/confirm", adminOnly, async (req, res) => {
  return res.status(410).json({ error: "Manual SMS linking is disabled. MVola SMS matching is automatic and single-use." });
});
// Improve a product description with AI while preserving only verified facts.
app.post("/api/products/:id/improve-description", adminOnly, async (req, res) => {
  try {
    const rows = await query("SELECT id,name,description,price_display,stock FROM products WHERE id=?", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Produit tsy hita." });
    const p = rows[0];
    const prompt = `Amboary ho description de vente mazava sy mahasarika amin'ny teny ${req.body.language || "Malagasy"}. Aza mamorona caractéristiques, matière, garantie, remise, livraison gratuite na zavatra tsy voasoratra. Raha tsy fantatra dia aza asiana. Produit: ${p.name}. Description efa misy: ${p.description || "Tsy misy"}. Prix: ${p.price_display} Ar. Avereno ny description fotsiny.`;
    const description = await generateTextWithFallback(prompt);
    res.json({ ok: true, description: String(description || "").trim() });
  } catch (e) { console.error("Improve product description:", e); res.status(502).json({ error: "Tsy nahomby ny fanatsarana description AI." }); }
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
app.get("/api/auto-ads", adminOnly, async (req, res) => {
  res.json(await query(`SELECT s.*,p.name AS product_name,p.stock,p.is_active FROM product_ad_schedules s JOIN products p ON p.id=s.product_id ORDER BY p.name`));
});
app.post("/api/auto-ads", adminOnly, async (req, res) => {
  const productId = Number(req.body?.productId);
  const publishTime = String(req.body?.publish_time || "09:00");
  const enabled = req.body?.is_enabled ? 1 : 0;
  if (!productId || !/^([01]\d|2[0-3]):[0-5]\d$/.test(publishTime)) return res.status(400).json({ error: "Produit sy oraire HH:MM ilaina." });
  const products = await query("SELECT id FROM products WHERE id=? AND is_active=1", [productId]);
  if (!products.length) return res.status(404).json({ error: "Produit tsy hita na tsy actif." });
  await query(`INSERT INTO product_ad_schedules (product_id,is_enabled,publish_time) VALUES (?,?,?)
    ON DUPLICATE KEY UPDATE is_enabled=VALUES(is_enabled),publish_time=VALUES(publish_time)`, [productId, enabled, `${publishTime}:00`]);
  res.json({ ok: true, note: "Fandaharam-pamoahana Page voatahiry. Ny publication Groupe dia mbola atao manuel amin'ny alalan'ny queue satria tsy misy Groups API ofisialy." });
});
app.delete("/api/auto-ads/:productId", adminOnly, async (req, res) => {
  await query("UPDATE product_ad_schedules SET is_enabled=0 WHERE product_id=?", [req.params.productId]);
  res.json({ ok: true });
});

app.post("/api/facebook/import-page-posts", adminOnly, async (req, res) => {
  try {
    if (!process.env.PAGE_ACCESS_TOKEN) return res.status(503).json({ error: "PAGE_ACCESS_TOKEN tsy napetraka ao amin'ny Render." });
    const version = process.env.META_GRAPH_VERSION || "v27.0";
    const pageId = process.env.META_PAGE_ID || "me";
    const fields = "id,message,created_time,permalink_url,full_picture";
    let nextUrl = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(pageId)}/published_posts`);
    nextUrl.searchParams.set("fields", fields);
    nextUrl.searchParams.set("limit", "50");
    nextUrl.searchParams.set("access_token", process.env.PAGE_ACCESS_TOKEN);
    const posts = [];
    // Import recent Page-owned posts; cap pagination to avoid long-running requests.
    for (let page = 0; page < 5 && nextUrl; page++) {
      const response = await fetch(nextUrl, { signal: AbortSignal.timeout(30000) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const metaError = data.error || {};
        const message = metaError.message || `Meta Graph API HTTP ${response.status}`;
        return res.status(502).json({ error: `Meta Page import: ${message}`, meta_code: metaError.code || null, meta_subcode: metaError.error_subcode || null, hint: "Hamarino ny Page Access Token, META_PAGE_ID, pages_read_engagement ary pages_read_user_content; ataovy azo antoka fa an'ny Page ilay token." });
      }
      posts.push(...(data.data || []));
      nextUrl = data.paging?.next ? new URL(data.paging.next) : null;
    }
    let imported = 0;
    for (const post of posts) {
      const message = String(post.message || "").trim();
      const imageUrl = post.full_picture || null;
      if (!message && !imageUrl) continue;
      const prompt = `Esory amin'ity publication Facebook ity ny angona vokatra izay voalaza mazava ihany. Aza mamorona prix, stock, taille, couleur, pointure na caractéristique. Avereno JSON: {"product_name":"","description":"","price_display":null,"attributes":{},"uncertain":[]}. Raha tsy voalaza dia null na string foana. Publication: ${message || "(image only)"}`;
      let extracted = null;
      try {
        let raw = await generateTextWithFallback(prompt);
        raw = raw.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
        const match = raw.match(/\{[\s\S]*\}/);
        extracted = JSON.parse(match ? match[0] : raw);
      } catch (aiError) { console.warn("Post text extraction failed:", aiError.message); }
      if (imageUrl) {
        try {
          let visual = await extractProductInfoFromImage(imageUrl, message);
          visual = visual.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
          const match = visual.match(/\{[\s\S]*\}/);
          const visualData = JSON.parse(match ? match[0] : visual);
          extracted = { ...(extracted || {}), ...visualData, uncertain: [...(extracted?.uncertain || []), ...(visualData.uncertain || [])] };
        } catch (imageError) { console.warn("Post image extraction failed:", imageError.message); }
      }
      await query(`INSERT INTO facebook_post_imports (facebook_post_id,post_url,post_message,image_url,ai_extracted_json)
        VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE post_url=VALUES(post_url),post_message=VALUES(post_message),image_url=VALUES(image_url),ai_extracted_json=COALESCE(VALUES(ai_extracted_json),ai_extracted_json)`,
        [post.id, post.permalink_url || null, message, imageUrl, extracted ? JSON.stringify(extracted) : null]);
      imported++;
    }
    res.json({ ok: true, found: posts.length, imported, note: "Publication Page nampidirina tao amin'ny queue. Tsy namorona stock na prix tsy voamarina ny bot." });
  } catch (e) {
    console.error("Facebook Page import:", e);
    res.status(500).json({ error: `Tsy nahomby ny import publication Page: ${e.message || "erreur serveur"}` });
  }
});
app.get("/api/facebook/imported-posts", adminOnly, async (req, res) => {
  const rows = await query("SELECT * FROM facebook_post_imports WHERE import_status='new' ORDER BY created_at DESC LIMIT 100");
  res.json(rows.map(r => ({ ...r, ai_extracted_json: typeof r.ai_extracted_json === 'string' ? JSON.parse(r.ai_extracted_json) : r.ai_extracted_json })));
});
app.post("/api/facebook/imported-posts/:id/ignore", adminOnly, async (req, res) => {
  await query("UPDATE facebook_post_imports SET import_status='ignored' WHERE id=?", [req.params.id]);
  res.json({ ok: true });
});
app.post("/api/facebook/imported-posts/:id/create-product", adminOnly, async (req, res) => {
  try {
    const rows = await query("SELECT * FROM facebook_post_imports WHERE id=? AND import_status='new'", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Publication importée introuvable." });
    const item = rows[0];
    const ai = typeof item.ai_extracted_json === 'string' ? JSON.parse(item.ai_extracted_json) : (item.ai_extracted_json || {});
    const name = String(ai.product_name || '').trim();
    if (!name) return res.status(400).json({ error: "Tsy nahita anarana produit azo antoka ny AI. Fenoy manuel aloha." });
    const price = Number.isFinite(Number(ai.price_display)) && ai.price_display !== null ? Number(ai.price_display) : 0;
    const result = await query("INSERT INTO products (name,description,image_url,facebook_post_id,price_display,price_minimum,stock,is_active) VALUES (?,?,?,?,?,0,0,1)", [name, String(ai.description || item.post_message || ''), item.image_url || '', item.facebook_post_id, price]);
    await query("UPDATE facebook_post_imports SET import_status='converted' WHERE id=?", [item.id]);
    res.json({ ok: true, productId: result.insertId, note: "Produit draft noforonina miaraka amin'ny stock 0. Ampidiro/hamarino ny stock, prix raha tsy fantatra, couleur, taille ary pointure alohan'ny hivarotana." });
  } catch (e) { console.error("Create imported product:", e); res.status(500).json({ error: "Tsy nahomby ny famoronana produit." }); }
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
  const campaigns = await query(`SELECT c.*,p.name AS product_name,COALESCE((SELECT pa.image_url FROM poster_assets pa WHERE pa.product_id=p.id AND pa.expires_at>CURRENT_TIMESTAMP ORDER BY pa.id DESC LIMIT 1),p.image_url) AS image_url FROM ad_campaigns c JOIN products p ON p.id=c.product_id WHERE c.archived_at IS NULL ORDER BY c.id DESC LIMIT 100`);
  for (const c of campaigns) c.groups = c.target_mode === "all" ? await query("SELECT id,name,group_url FROM facebook_groups WHERE is_active=1 ORDER BY name") : await query(`SELECT g.id,g.name,g.group_url FROM ad_campaign_groups x JOIN facebook_groups g ON g.id=x.group_id WHERE x.campaign_id=?`, [c.id]);
  res.json(campaigns);
});

// Archive old campaigns and attempt to remove their connected Page posts only after an explicit Dashboard action.
app.post("/api/campaigns/archive-all", adminOnly, async (req, res) => {
  const campaigns = await query("SELECT id,page_post_id FROM ad_campaigns WHERE archived_at IS NULL");
  const schedules = await query("UPDATE product_ad_schedules SET is_enabled=0");
  const results = [];
  for (const campaign of campaigns) {
    if (!campaign.page_post_id) { results.push({ id:campaign.id, result:"archived_no_page_post" }); continue; }
    if (!process.env.PAGE_ACCESS_TOKEN) { results.push({ id:campaign.id, result:"page_token_missing" }); continue; }
    try {
      const version = process.env.META_GRAPH_VERSION || "v27.0";
      const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(campaign.page_post_id)}?access_token=${encodeURIComponent(process.env.PAGE_ACCESS_TOKEN)}`, { method:"DELETE", signal:AbortSignal.timeout(20000) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success === false) { results.push({ id:campaign.id, result:"page_delete_failed", error:data.error?.message || "Meta delete failed" }); continue; }
      results.push({ id:campaign.id, result:"page_post_deleted" });
    } catch (error) { results.push({ id:campaign.id, result:"page_delete_failed", error:error.message }); }
  }
  await query("UPDATE ad_campaigns SET archived_at=CURRENT_TIMESTAMP WHERE archived_at IS NULL");
  res.json({ ok:true, archived:campaigns.length, schedules_disabled:true, page_results:results, note:"Nafenina ny anciennes campagnes tao amin'ny Dashboard; noezahina nofafana tamin'ny Page ihany koa ireo post manana page_post_id. Jereo ny page_results raha nisy tsy voafafa." });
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


async function graphCommentAction(path, body) {
  if (!process.env.PAGE_ACCESS_TOKEN) throw new Error("PAGE_ACCESS_TOKEN tsy voapetraka.");
  const version = process.env.META_GRAPH_VERSION || "v27.0";
  const params = new URLSearchParams({ access_token: process.env.PAGE_ACCESS_TOKEN });
  const response = await fetch(`https://graph.facebook.com/${version}/${path}?${params}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Meta comment API: ${JSON.stringify(data)}`);
  return data;
}
async function handlePageComment(change) {
  const value = change?.value || {};
  if (value.item !== "comment" || value.verb !== "add") return;
  const commentId = String(value.comment_id || value.id || "");
  const message = String(value.message || "").trim();
  const fromId = String(value.from?.id || "");
  if (!commentId || !message || (process.env.META_PAGE_ID && fromId === String(process.env.META_PAGE_ID))) return;
  if (String(process.env.AUTO_COMMENT_REPLY_ENABLED || "").toLowerCase() !== "true") {
    console.log("[PAGE COMMENT] received; auto reply disabled. Enable AUTO_COMMENT_REPLY_ENABLED=true after Meta permissions are ready.");
    return;
  }
  const claim = await query("INSERT IGNORE INTO page_comment_auto_replies (comment_id,post_id,comment_text,status) VALUES (?,?,?,'processing')",
    [commentId, value.post_id || null, message]);
  if (!claim.affectedRows) return;
  try {
    const products = await listProducts();
    const instructions = process.env.AUTO_COMMENT_INSTRUCTIONS ||
      "Valio amin'ny fomba sariaka sy fohy amin'ny teny nampiasain'ny mpaneho hevitra. Aza mamorona vidiny, stock, garantie, livraison na toetra tsy ao amin'ny lisitry ny vokatra. Raha mangataka MP/inbox/prive ilay olona dia mode=private. Raha fanontaniana tsotra dia mode=public. Raha spam, insult, na tsy misy ifandraisany dia mode=skip.";
    const prompt = `Ianao no mpitantana ny commentaires Facebook an'ny pejy fivarotana. Valio amin'ny fomba marina sy fohy. Toromarika fanampiny: ${instructions}
Commentaire: ${message}
Vokatra sy vidiny tena misy: ${products.map(p => `${p.name}: ${p.price_display} Ar; stock ${p.available_stock ?? p.stock}`).join("\\n")}
Valio JSON tokana tsy misy markdown: {"mode":"public|private|skip","reply":"valiny fohy"}. Raha mangataka MP, message privé, inbox na miresaka amin'ny admin ilay olona dia mode private. Raha tsy azo valiana tsy misy vinavina dia mode skip.`;
    const raw = await generateTextWithFallback(prompt);
    const cleaned = String(raw || "").replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("AI tsy namerina JSON valid.");
    const decision = JSON.parse(match[0]);
    const mode = ["public","private","skip"].includes(decision.mode) ? decision.mode : "skip";
    const reply = String(decision.reply || "").trim().slice(0, 900);
    if (mode === "skip" || !reply) {
      await query("UPDATE page_comment_auto_replies SET reply_mode='skip',status='skipped' WHERE comment_id=?", [commentId]);
      return;
    }
    if (mode === "private") {
      await graphCommentAction(`${encodeURIComponent(commentId)}/private_replies`, { message: reply });
    } else {
      await graphCommentAction(`${encodeURIComponent(commentId)}/comments`, { message: reply });
    }
    await query("UPDATE page_comment_auto_replies SET reply_mode=?,reply_text=?,status='sent' WHERE comment_id=?", [mode, reply, commentId]);
  } catch (error) {
    await query("UPDATE page_comment_auto_replies SET status='error',error_text=? WHERE comment_id=?", [String(error.message || error).slice(0, 1000), commentId]);
    console.error("[PAGE COMMENT AUTO REPLY ERROR]", { commentId, error: error.message });
  }
}

app.post("/webhook", async (req, res) => {
  // Validate Meta's SHA-256 signature before trusting webhook events.
  if (!verifyMetaSignature(req)) return res.sendStatus(401);
  // Acknowledge quickly; process events asynchronously.
  res.sendStatus(200);
  try {
    for (const entry of (req.body.entry || [])) {
      for (const change of (entry.changes || [])) {
        if (change.field === "feed") {
          try { await handlePageComment(change); }
          catch (commentError) { console.error("[PAGE COMMENT WEBHOOK ERROR]", commentError.message); }
        }
      }
      for (const event of (entry.messaging || [])) {
        const psid = event.sender && event.sender.id;
        if (!psid || (event.message && event.message.is_echo) || (!event.message && !event.postback)) continue;
        try {
          await handleMessengerEvent(psid, event);
        } catch (eventError) {
          const payload = event.postback?.payload || event.message?.quick_reply?.payload || '';
          console.error('[WEBHOOK EVENT ERROR]', { payload: String(payload).slice(0, 120), error: eventError.message, stack: eventError.stack });
        }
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
    const firstPhoto = await query("SELECT id FROM product_photos WHERE product_id=? ORDER BY sort_order,id LIMIT 1", [req.params.id]);
    if (firstPhoto.length) await query("UPDATE product_photos SET image_url=?,public_id=?,sort_order=1 WHERE id=?", [uploaded.secure_url, uploaded.public_id, firstPhoto[0].id]);
    else await query("INSERT INTO product_photos (product_id,image_url,public_id,sort_order) VALUES (?,?,?,1)", [req.params.id, uploaded.secure_url, uploaded.public_id]);
    res.json({ ok: true, image_url: uploaded.secure_url });
  } catch (e) { console.error("Product image upload:", e); res.status(500).json({ error: e.message || "Tsy nahomby ny upload sary." }); }
});

// Real product gallery: keep at most three original product photos per product.
app.get("/api/products/:id/photos", adminOnly, async (req, res) => {
  try { res.json(await query("SELECT id,image_url,sort_order FROM product_photos WHERE product_id=? ORDER BY sort_order,id LIMIT 3", [req.params.id])); }
  catch (e) { res.status(500).json({ error: e.message || "Tsy afaka naka ny sarin'ny produit." }); }
});
app.post("/api/products/:id/photos", adminOnly, imageUpload.array("images", 3), async (req, res) => {
  try {
    const product = await query("SELECT id,image_url FROM products WHERE id=?", [req.params.id]);
    if (!product.length) return res.status(404).json({ error: "Produit tsy hita." });
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: "Misafidiana sary 1 hatramin'ny 3." });
    const current = await query("SELECT id FROM product_photos WHERE product_id=?", [req.params.id]);
    if (current.length + files.length > 3) return res.status(400).json({ error: `Sary 3 farafahabetsany. Efa misy ${current.length}; fafao aloha izay tsy ilaina.` });
    if (!cloudReady()) return res.status(503).json({ error: "CLOUDINARY_URL tsy voapetraka ao Render." });
    const saved = [];
    for (const file of files) {
      const uploaded = await uploadBuffer(file.buffer, "messenger-commerce/products/gallery");
      const order = current.length + saved.length + 1;
      const result = await query("INSERT INTO product_photos (product_id,image_url,public_id,sort_order) VALUES (?,?,?,?)", [req.params.id, uploaded.secure_url, uploaded.public_id, order]);
      saved.push({ id: result.insertId, image_url: uploaded.secure_url, sort_order: order });
    }
    // Keep legacy single-photo field populated for poster and integrations.
    if (!product[0].image_url && saved[0]) await query("UPDATE products SET image_url=? WHERE id=?", [saved[0].image_url, req.params.id]);
    res.json({ ok: true, photos: saved });
  } catch (e) { console.error("Product gallery upload:", e); res.status(500).json({ error: e.message || "Tsy nahomby ny upload galerie." }); }
});
app.delete("/api/products/:id/photos/:photoId", adminOnly, async (req, res) => {
  try {
    const rows = await query("SELECT id,public_id FROM product_photos WHERE id=? AND product_id=?", [req.params.photoId, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Sary tsy hita." });
    if (rows[0].public_id && cloudReady()) {
      try { const { v2: cloudinary } = require("cloudinary"); cloudinary.config({ secure: true }); await cloudinary.uploader.destroy(rows[0].public_id, { resource_type: "image", invalidate: true }); }
      catch (e) { console.warn("Cloudinary photo cleanup:", e.message); }
    }
    await query("DELETE FROM product_photos WHERE id=?", [req.params.photoId]);
    const remaining = await query("SELECT image_url FROM product_photos WHERE product_id=? ORDER BY sort_order,id LIMIT 1", [req.params.id]);
    if (remaining.length) await query("UPDATE products SET image_url=? WHERE id=?", [remaining[0].image_url, req.params.id]);
    else await query("UPDATE products SET image_url=NULL WHERE id=?", [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message || "Tsy nahomby ny famafana sary." }); }
});

app.post("/api/posters/generate", adminOnly, async (req, res) => {
  try {
    if (!cloudReady()) return res.status(503).json({ error: "CLOUDINARY_URL tsy mbola napetraka ao amin’ny Render." });
    const products = await query("SELECT id,name,description,image_url,price_display FROM products WHERE id=? AND is_active=1", [req.body.productId]);
    if (!products.length) return res.status(404).json({ error: "Produit tsy hita na tsy actif." });
    await cleanupExpiredPosters();
    if (!products[0].image_url) return res.status(400).json({ error: "Tsy mbola manana sary ity produit ity. Ampidiro aloha ny sariny." });
    const poster = await generatePoster(products[0]);
    res.json({ ok: true, poster, note: poster.generation_mode === "gemini-image" ? "Affiche novokarin’ny Gemini Image. Voafafa ho azy rehefa afaka 30 andro; ny sary produit kosa mitoetra." : "Tsy nisy quota image IA, ka natao affiche automatique avy amin’ny sary tena izy sy ny design an’ny boutique. Voafafa rehefa afaka 30 andro; ny sary produit kosa mitoetra." });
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
  if (image_url && /^https:\/\//i.test(image_url)) await query("INSERT INTO product_photos (product_id,image_url,sort_order) VALUES (?,?,1)", [result.insertId, image_url]);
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
  const exists = await query("SELECT id FROM products WHERE id=?", [req.params.id]);
  if (!exists.length) return res.status(404).json({ error: "Produit tsy hita." });
  await query("UPDATE products SET is_active=0,deleted_at=CURRENT_TIMESTAMP WHERE id=?", [req.params.id]);
  await query("UPDATE product_ad_schedules SET is_enabled=0 WHERE product_id=?", [req.params.id]);
  res.json({ ok: true, deleted: "trash", restore_days: 30, note: "Produit nafindra ao amin'ny corbeille 30 jours; voatahiry ny commandes sy historique." });
});
app.post("/api/products/archive-all", adminOnly, async (req, res) => {
  const result = await query("UPDATE products SET is_active=0,deleted_at=CURRENT_TIMESTAMP WHERE deleted_at IS NULL");
  await query("UPDATE product_ad_schedules SET is_enabled=0");
  res.json({ ok:true, moved_to_trash:result.affectedRows, restore_days:30, note:"Nafindra ao amin'ny corbeille daholo ny produits; tsy voafafa ny commandes sy paiements." });
});
app.get("/api/products/trash", adminOnly, async (req, res) => {
  res.json(await query("SELECT id,name,image_url,deleted_at,DATEDIFF(DATE_ADD(deleted_at,INTERVAL 30 DAY),CURRENT_TIMESTAMP) AS days_left FROM products WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC"));
});
app.post("/api/products/:id/restore", adminOnly, async (req, res) => {
  const rows = await query("SELECT id FROM products WHERE id=? AND deleted_at IS NOT NULL AND deleted_at>=DATE_SUB(CURRENT_TIMESTAMP,INTERVAL 30 DAY)", [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: "Tsy hita ao amin'ny corbeille na efa mihoatra ny 30 jours." });
  await query("UPDATE products SET is_active=1,deleted_at=NULL WHERE id=?", [req.params.id]);
  res.json({ ok: true, note: "Naverina tao amin'ny catalogue ilay produit." });
});
app.delete("/api/products/:id/permanent", adminOnly, async (req, res) => {
  const rows = await query("SELECT id FROM products WHERE id=? AND deleted_at IS NOT NULL AND deleted_at<DATE_SUB(CURRENT_TIMESTAMP,INTERVAL 30 DAY)", [req.params.id]);
  if (!rows.length) return res.status(409).json({ error: "Tsy azo fafana définitivement raha mbola ao anatin'ny 30 jours." });
  const used = await query("SELECT (SELECT COUNT(*) FROM order_items WHERE product_id=?) AS orders_count,(SELECT COUNT(*) FROM ad_campaigns WHERE product_id=?) AS campaigns_count", [req.params.id, req.params.id]);
  if (Number(used[0].orders_count)||Number(used[0].campaigns_count)) return res.status(409).json({ error: "Tazonina ho archive ity produit ity satria mbola misy historique commande na publicité mifandray aminy." });
  await query("DELETE FROM carts WHERE product_id=?", [req.params.id]);
  await query("DELETE FROM poster_assets WHERE product_id=?", [req.params.id]);
  await query("DELETE FROM product_ad_schedules WHERE product_id=?", [req.params.id]);
  await query("DELETE FROM product_photos WHERE product_id=?", [req.params.id]);
  await query("DELETE FROM product_variants WHERE product_id=?", [req.params.id]);
  await query("DELETE FROM products WHERE id=?", [req.params.id]);
  res.json({ ok: true, note: "Produit voafafa définitivement." });
});
// Product variant management: only combinations with positive stock are offered to customers.
app.get("/api/products/:id/variants", adminOnly, async (req, res) => {
  try { const rows = await query("SELECT id,product_id,attributes_json,stock,is_active FROM product_variants WHERE product_id=? AND is_active=1 ORDER BY id", [req.params.id]); res.json(rows.map(row => ({ ...row, attributes: typeof row.attributes_json === "string" ? JSON.parse(row.attributes_json) : row.attributes_json }))); }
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
  try {
    const customerColumns = await query("SHOW COLUMNS FROM customers");
    const hasClientCode = customerColumns.some(column => column.Field === "client_code");
    const orders = await query(`SELECT o.*${hasClientCode ? ",c.client_code" : ",NULL AS client_code"} FROM orders o LEFT JOIN customers c ON c.psid=o.psid ORDER BY o.created_at DESC LIMIT 100`);
    for (const order of orders) {
      order.items = await query("SELECT product_name,quantity,unit_price,variant_id,variant_attributes FROM order_items WHERE order_id=? ORDER BY id", [order.id]);
      order.items = order.items.map(item => ({ ...item, attributes: item.variant_attributes ? (typeof item.variant_attributes === "string" ? JSON.parse(item.variant_attributes) : item.variant_attributes) : {} }));
      order.payment_evidence = (await query("SELECT evidence_type,image_url,extracted_reference,extracted_amount,review_status,created_at FROM payment_evidence WHERE order_code=? LIMIT 1", [order.order_code]))[0] || null;
      order.payment_sms = (await query("SELECT transaction_reference,received_at,review_status FROM payment_sms WHERE linked_order_code=? AND review_status IN ('auto_paid','linked') LIMIT 1", [order.order_code]))[0] || null;
    }
    res.json(orders);
  } catch (e) {
    console.error("Admin orders API:", e);
    res.status(500).json({ error: `Tsy afaka naka commandes: ${e.message || "erreur base de données"}` });
  }
});
app.post("/api/orders/:code/mark-paid", adminOnly, async (req, res) => {
  return res.status(410).json({ error: "Manual payment confirmation is disabled. Only a matching incoming MVola SMS can mark an order as paid." });
});
app.post("/api/payment-sms/:id/confirm", adminOnly, async (req, res) => {
  return res.status(410).json({ error: "Manual SMS linking is disabled. MVola SMS matching is automatic and single-use." });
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

async function publishDailyPageAds() {
  if (!process.env.PAGE_ACCESS_TOKEN || !process.env.META_PAGE_ID) return;
  const timezone = process.env.APP_TIMEZONE || "Indian/Antananarivo";
  const nowParts = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const part = key => nowParts.find(x => x.type === key)?.value || "00";
  const today = `${part("year")}-${part("month")}-${part("day")}`;
  const nowTime = `${part("hour")}:${part("minute")}:00`;
  // Query due rows separately to keep date/time comparisons in the configured Madagascar timezone.
  const due = await query(`SELECT s.*,p.name,p.description,p.price_display,p.image_url,p.stock,p.is_active
    FROM product_ad_schedules s JOIN products p ON p.id=s.product_id
    WHERE s.is_enabled=1 AND p.is_active=1 AND (s.last_run_date IS NULL OR s.last_run_date < ?) AND (s.last_attempt_date IS NULL OR s.last_attempt_date < ?) AND s.publish_time <= ?`, [today, today, nowTime]);
  for (const schedule of due) {
    await query("UPDATE product_ad_schedules SET last_attempt_date=? WHERE product_id=?", [today, schedule.product_id]);
    try {
      const stockRows = await query(`SELECT p.stock,CASE WHEN EXISTS(SELECT 1 FROM product_variants v WHERE v.product_id=p.id)
        THEN (SELECT COALESCE(SUM(v2.stock),0) FROM product_variants v2 WHERE v2.product_id=p.id AND v2.is_active=1)
        ELSE p.stock END AS available_stock FROM products p WHERE p.id=? AND p.is_active=1`, [schedule.product_id]);
      const availableStock = Number(stockRows[0]?.available_stock || 0);
      if (!stockRows.length || availableStock <= 0) {
        await query("UPDATE product_ad_schedules SET is_enabled=0 WHERE product_id=?", [schedule.product_id]);
        continue;
      }
      if (!schedule.image_url) continue;
      const prompt = `Manorata publicité Facebook vaovao sy tsy mitovy amin'ny andro teo aloha amin'ny teny Malagasy. Produit: ${schedule.name}. Description voamarina: ${schedule.description || "Tsy misy"}. Prix: ${Number(schedule.price_display).toLocaleString("fr-FR")} Ar. Stock misy: ${availableStock}. Mamoròna JSON {"title":"","copy":"","hashtags":""}. Aza mamorona remise, livraison gratuite, garantie, caractéristiques na fampanantenana tsy voamarina.`;
      let raw = await generateTextWithFallback(prompt);
      raw = raw.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
      const ad = JSON.parse(raw);
      const poster = await generatePoster({ id: schedule.product_id, name: schedule.name, price_display: schedule.price_display, image_url: schedule.image_url });
      const message = [ad.title, ad.copy, ad.hashtags].filter(Boolean).join("\n\n");
      const version = process.env.META_GRAPH_VERSION || "v27.0";
      const params = new URLSearchParams({ access_token: process.env.PAGE_ACCESS_TOKEN, url: poster.image_url, caption: message, published: "true" });
      const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(process.env.META_PAGE_ID)}/photos`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: params });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message || "Meta Page publish failed");
      const saved = await query("INSERT INTO ad_campaigns (product_id,title,copy_text,hashtags,target_mode,status,page_post_id,page_published_at) VALUES (?,?,?,?,'all','published_page',?,CURRENT_TIMESTAMP)", [schedule.product_id, ad.title, ad.copy, ad.hashtags || "", result.post_id || result.id]);
      await query("UPDATE product_ad_schedules SET last_run_date=?,last_campaign_id=? WHERE product_id=?", [today, saved.insertId, schedule.product_id]);
      console.log("[AUTO ADS] Published daily Page campaign", { productId: schedule.product_id, postId: result.post_id || result.id });
    } catch (error) { console.error("[AUTO ADS] Daily publish failed:", schedule.product_id, error.message); }
  }
}

async function ensureColumn(table, column, definition) {
  const rows = await query(`SHOW COLUMNS FROM ${table}`);
  if (!rows.some(row => row.Field === column)) {
    await query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    console.log(`[DB MIGRATION] Added ${table}.${column}`);
  }
}
async function ensureDatabaseCompatibility() {
  // Safe additive checks for databases upgraded from earlier bot versions.
  await ensureColumn("products", "deleted_at", "DATETIME NULL");
  await ensureColumn("ad_campaigns", "archived_at", "DATETIME NULL");
  for (const [column, definition] of Object.entries({
    client_code: "VARCHAR(32) NULL", full_name: "VARCHAR(180) NULL", phone: "VARCHAR(40) NULL",
    delivery_address: "TEXT NULL", preferred_language: "VARCHAR(8) NULL"
  })) await ensureColumn("customers", column, definition);
  const customerIndexes = await query("SHOW INDEX FROM customers");
  if (!customerIndexes.some(index => index.Key_name === "uniq_customer_code")) await query("ALTER TABLE customers ADD UNIQUE KEY uniq_customer_code (client_code)");
  await query("UPDATE customers SET client_code=CONCAT('CL-',LPAD(id,7,'0')) WHERE client_code IS NULL");

  await query(`CREATE TABLE IF NOT EXISTS product_variants (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, product_id BIGINT UNSIGNED NOT NULL,
    variant_key VARCHAR(700) NOT NULL, attributes_json JSON NOT NULL, stock INT NOT NULL DEFAULT 0,
    is_active TINYINT(1) NOT NULL DEFAULT 1, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_product_variant (product_id,variant_key), INDEX idx_variant_stock (product_id,is_active,stock),
    CONSTRAINT fk_variant_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
  )`);
  await ensureColumn("carts", "variant_id", "BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER product_id");
  await ensureColumn("carts", "unit_price", "DECIMAL(12,2) NULL AFTER quantity");
  const cartIndexes = await query("SHOW INDEX FROM carts");
  if (cartIndexes.some(index => index.Key_name === "uniq_cart_item")) await query("ALTER TABLE carts DROP INDEX uniq_cart_item");
  const cartIndexesAfter = await query("SHOW INDEX FROM carts");
  if (!cartIndexesAfter.some(index => index.Key_name === "uniq_cart_variant")) await query("ALTER TABLE carts ADD UNIQUE KEY uniq_cart_variant (psid,product_id,variant_id)");
  await ensureColumn("order_items", "variant_id", "BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER product_id");
  await ensureColumn("order_items", "variant_attributes", "JSON NULL AFTER variant_id");
  await ensureColumn("conversations", "context_json", "JSON NULL AFTER state");
  await ensureColumn("conversations", "bot_enabled", "TINYINT(1) NOT NULL DEFAULT 0");
  await ensureColumn("conversations", "welcome_sent", "TINYINT(1) NOT NULL DEFAULT 0");
  await ensureColumn("conversations", "handover_started_at", "DATETIME NULL AFTER context_json");
  await ensureColumn("conversations", "admin_last_activity_at", "DATETIME NULL AFTER handover_started_at");

  await query(`CREATE TABLE IF NOT EXISTS product_ad_schedules (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, product_id BIGINT UNSIGNED NOT NULL,
    is_enabled TINYINT(1) NOT NULL DEFAULT 0, publish_time TIME NOT NULL DEFAULT '09:00:00',
    last_run_date DATE NULL, last_attempt_date DATE NULL, last_campaign_id BIGINT UNSIGNED NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_product_ad_schedule (product_id),
    CONSTRAINT fk_ad_schedule_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
  )`);
  await query(`CREATE TABLE IF NOT EXISTS poster_assets (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, product_id BIGINT UNSIGNED NOT NULL,
    title VARCHAR(220) NOT NULL, public_id VARCHAR(255) NOT NULL UNIQUE, image_url TEXT NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, expires_at DATETIME NOT NULL,
    INDEX idx_poster_expiry (expires_at), INDEX idx_poster_product (product_id),
    CONSTRAINT fk_poster_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
  )`);
  await query(`CREATE TABLE IF NOT EXISTS facebook_post_imports (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, facebook_post_id VARCHAR(180) NOT NULL,
    post_url TEXT NULL, post_message TEXT NULL, image_url TEXT NULL, ai_extracted_json JSON NULL,
    import_status ENUM('new','reviewed','converted','ignored') NOT NULL DEFAULT 'new',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_import_post (facebook_post_id)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS product_photos (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    product_id BIGINT UNSIGNED NOT NULL,
    image_url TEXT NOT NULL,
    public_id VARCHAR(255) NULL,
    sort_order TINYINT UNSIGNED NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_product_photos (product_id,sort_order),
    CONSTRAINT fk_product_photos_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
  )`);
  await query(`INSERT INTO product_photos (product_id,image_url,sort_order)
    SELECT p.id,p.image_url,1 FROM products p
    WHERE p.image_url IS NOT NULL AND p.image_url<>''
      AND NOT EXISTS (SELECT 1 FROM product_photos ph WHERE ph.product_id=p.id)`);
  await query(`CREATE TABLE IF NOT EXISTS page_comment_auto_replies (
    comment_id VARCHAR(120) PRIMARY KEY,
    post_id VARCHAR(120) NULL,
    comment_text TEXT NULL,
    reply_mode VARCHAR(20) NULL,
    reply_text TEXT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'processing',
    error_text TEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_comment_reply_status (status,created_at)
  )`);
  console.log("[DB MIGRATION] Compatibility checks complete.");
}

app.use("/api", (req, res) => res.status(404).json({ error: "API endpoint introuvable." }));

// Express 4 does not automatically serialize every asynchronous route failure.
app.use((error, req, res, next) => {
  console.error("[HTTP ERROR]", error);
  if (res.headersSent) return next(error);
  res.status(error.status || 500).json({ error: error.message || "Erreur serveur." });
});

const port = Number(process.env.PORT || 3000);
if (require.main === module) {
  ensureDatabaseCompatibility().catch(error => console.error("[DB MIGRATION] Compatibility check failed:", error.message)).finally(() => {
    app.listen(port, () => {
      console.log(`Commerce bot running on http://localhost:${port}`);
      if (process.env.PAGE_ACCESS_TOKEN) {
        setupMessengerProfile()
          .then(() => console.log("[MESSENGER] Get Started and persistent menu restored."))
          .catch(error => console.error("[MESSENGER] Could not restore persistent menu:", error.message));
      } else {
        console.warn("[MESSENGER] PAGE_ACCESS_TOKEN missing; persistent menu setup skipped.");
      }
    });
    // Start background jobs only after the additive DB compatibility checks have run.
    cleanupExpiredPosters().catch(e => console.error("Initial poster cleanup:", e.message));
    setInterval(() => cleanupExpiredPosters().catch(e => console.error("Scheduled poster cleanup:", e.message)), 6 * 60 * 60 * 1000).unref();
    publishDailyPageAds().catch(e => console.error("Initial daily ad check:", e.message));
    setInterval(() => publishDailyPageAds().catch(e => console.error("Daily ad scheduler:", e.message)), 60 * 1000).unref();
  });
}
module.exports = app;
