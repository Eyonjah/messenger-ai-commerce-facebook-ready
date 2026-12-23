const { query } = require('./db');
const crypto = require('crypto');
const { autoMatchMVolaPayment } = require('./services/payment/auto-match');
const { answerWithGemini, analyzeImageWithFallback, extractPublicProductLinkText, matchCatalogueProductsFromText, extractPaymentEvidenceFromImage } = require('./gemini');
const { listProducts, listCatalogueForMatching, getVariantSelection, addToCart, getCart, clearCart, createPendingOrder } = require('./commerce');
const { sendText, sendImage, sendQuickReplies, sendGenericTemplate, sendButtonTemplate } = require('./messenger');
const PAYMENT_ACCOUNT = require('./services/payment/payment-account');

function paymentInstruction(total) {
  const amount = Number(total || 0).toLocaleString('fr-FR');
  return `Alefaso amin'ny MVola ${PAYMENT_ACCOUNT.number} (${PAYMENT_ACCOUNT.name}) ny paiement: ${amount} Ar. Rehefa vita dia alefaso eto ny capture na référence.`;
}

const HANDOVER_TIMEOUT_MS = 15 * 60 * 1000;
const PICKUP_ADDRESS = 'Tanambao Fianarantsoa - Fiangonana katolika';
const PICKUP_PHONE = '0344675687';
const MAIN_MENU = [
  { title: '🔎 Mitady produit', payload: 'SEARCH_PRODUCT' },
  { title: '🛍️ Catalogue', payload: 'CATALOGUE' },
  { title: '🛒 Panier', payload: 'CART' },
  { title: '📦 Commander', payload: 'CHECKOUT' },
  { title: '🚚 Livraison', payload: 'DELIVERY_FEES' },
  { title: '👤 Admin humain', payload: 'HUMAN_HANDOVER' },
  { title: '🌐 Fiteny / Langue', payload: 'LANGUAGE_MENU' },
  { title: 'WhatsApp 034 46 756 87', payload: 'WHATSAPP_CONTACT' }
];
function parseContext(row) {
  if (!row?.context_json) return {};
  try { return typeof row.context_json === 'string' ? JSON.parse(row.context_json) : row.context_json; }
  catch { return {}; }
}
async function getConversation(psid) {
  const rows = await query('SELECT * FROM conversations WHERE psid=?', [psid]);
  const row = rows[0] || { handover: 0, state: 'chat', context_json: null, bot_enabled: 0, welcome_sent: 0 };
  if (Number(row.handover) === 1) {
    const last = row.admin_last_activity_at || row.handover_started_at || row.updated_at;
    const lastMs = last ? new Date(last).getTime() : Date.now();
    if (Date.now() - lastMs >= HANDOVER_TIMEOUT_MS) {
      await query("UPDATE conversations SET handover=0,state='chat',context_json=NULL,handover_started_at=NULL,admin_last_activity_at=NULL WHERE psid=?", [psid]);
      return { ...row, handover: 0, state: 'chat', context_json: null };
    }
  }
  return row;
}
async function saveConversation(psid, { handover, state, context, startHandover = false } = {}) {
  const current = await getConversation(psid);
  const nextHandover = handover === undefined ? Number(current.handover || 0) : (handover ? 1 : 0);
  const nextState = state === undefined ? (current.state || 'chat') : state;
  const nextContext = context === undefined ? parseContext(current) : context;
  await query(`INSERT INTO conversations (psid,handover,state,context_json,handover_started_at,admin_last_activity_at)
    VALUES (?,?,?,?,IF(?=1,CURRENT_TIMESTAMP,NULL),IF(?=1,CURRENT_TIMESTAMP,NULL))
    ON DUPLICATE KEY UPDATE handover=VALUES(handover),state=VALUES(state),context_json=VALUES(context_json),
    handover_started_at=IF(?=1,CURRENT_TIMESTAMP,IF(VALUES(handover)=0,NULL,handover_started_at)),
    admin_last_activity_at=IF(?=1,CURRENT_TIMESTAMP,IF(VALUES(handover)=0,NULL,admin_last_activity_at))`,
    [psid, nextHandover, nextState, JSON.stringify(nextContext), startHandover ? 1 : 0, startHandover ? 1 : 0, startHandover ? 1 : 0, startHandover ? 1 : 0]);
}
async function ensureCustomer(psid) {
  await query('INSERT INTO customers (psid) VALUES (?) ON DUPLICATE KEY UPDATE updated_at=CURRENT_TIMESTAMP', [psid]);
  let rows = await query('SELECT id,client_code,preferred_language,full_name,phone,delivery_address FROM customers WHERE psid=?', [psid]);
  if (rows.length && !rows[0].client_code) {
    const code = `CL-${String(rows[0].id).padStart(7, '0')}`;
    await query('UPDATE customers SET client_code=? WHERE id=?', [code, rows[0].id]);
    rows[0].client_code = code;
  }
  return rows[0] || null;
}
async function sendLanguageChoice(psid) {
  return sendQuickReplies(psid, 'Tongasoa! Safidio ny fiteny tianao hampiasaina / Choose your language:', [
    { title: 'Malagasy', payload: 'LANG_MG' },
    { title: 'Français', payload: 'LANG_FR' },
    { title: 'English', payload: 'LANG_EN' }
  ]);
}
async function mainMenu(psid, text = '') {
  const rows = await query('SELECT preferred_language FROM customers WHERE psid=?', [psid]);
  const language = rows[0]?.preferred_language || 'mg';
  const menus = {
    mg: ['🔎 Mitady produit','🛍️ Catalogue','🛒 Panier','📦 Commander','🚚 Livraison','👤 Admin humain','🌐 Fiteny / Langue'],
    fr: ['🔎 Chercher un produit','🛍️ Catalogue','🛒 Panier','📦 Commander','🚚 Livraison','👤 Admin humain','🌐 Langue'],
    en: ['🔎 Find a product','🛍️ Catalogue','🛒 Cart','📦 Checkout','🚚 Delivery','👤 Human support','🌐 Language']
  };
  const labels = menus[language] || menus.mg;
  const payloads = ['SEARCH_PRODUCT','CATALOGUE','CART','CHECKOUT','DELIVERY_FEES','HUMAN_HANDOVER','LANGUAGE_MENU'];
  const defaultText = language === 'fr' ? 'Bienvenue ! Que souhaitez-vous faire ?' : language === 'en' ? 'Welcome! What would you like to do?' : 'Tongasoa! Inona no tianao hatao?';
  return sendQuickReplies(psid, `${text || defaultText}\n\n📍 Retrait: ${PICKUP_ADDRESS}\nTel: ${PICKUP_PHONE}`, [...payloads.map((payload, i) => ({ title: labels[i], payload })), { title: 'WhatsApp 034 46 756 87', payload: 'WHATSAPP_CONTACT' }]);
}
async function getProductPhotos(productId) {
  try {
    const rows = await query('SELECT id,image_url FROM product_photos WHERE product_id=? ORDER BY sort_order,id LIMIT 7', [productId]);
    const urls = rows.map(r => r.image_url).filter(url => /^https:\/\//i.test(url));
    const productRows = await query('SELECT image_url FROM products WHERE id=?', [productId]);
    const main = productRows[0]?.image_url;
    if (main && /^https:\/\//i.test(main) && !urls.includes(main) && urls.length < 7) urls.unshift(main);
    return [...new Set(urls)].slice(0, 7);
  } catch (e) {
    if (e.code !== 'ER_NO_SUCH_TABLE' && e.code !== '42S02') throw e;
    return [];
  }
}
async function showProductPhotos(psid, productId, productName) {
  const photos = await getProductPhotos(productId);
  if (!photos.length) {
    const rows = await query('SELECT image_url FROM products WHERE id=?', [productId]);
    if (rows[0]?.image_url && /^https:\/\//i.test(rows[0].image_url)) photos.push(rows[0].image_url);
  }
  if (photos.length) {
    await sendText(psid, `📸 Sarin'ny ${productName} (${photos.length} sary):`);
    // Send each original photo as a clean Messenger image attachment: no purchase buttons/cards.
    for (const url of photos.slice(0, 7)) await sendImage(psid, url);
  } else {
    await sendText(psid, 'Mbola tsy misy sary voatahiry ho an’ity produit ity.');
  }
  return photos.length;
}
async function showProducts(psid, search = '') {
  const products = await listProducts(search);
  if (!products.length) { await sendText(psid, 'Tsy nahita produit misy stock mifanaraka amin’izany aho. Andramo teny hafa na mifandraisa amin’ny admin.'); return; }
  const elements = [];
  for (const p of products) {
    const variants = await query('SELECT attributes_json,stock FROM product_variants WHERE product_id=? AND is_active=1 AND stock>0 ORDER BY id LIMIT 8', [p.id]);
    const availableOptions = variants.map(v => {
      const attrs = typeof v.attributes_json === 'string' ? JSON.parse(v.attributes_json) : v.attributes_json;
      return `${Object.values(attrs || {}).join('/') } (${v.stock})`;
    });
    const optionsText = availableOptions.length ? ` • ${availableOptions.join(', ')}` : '';
    elements.push({
      title: p.name,
      subtitle: `${Number(p.price_display).toLocaleString('fr-FR')} Ar • Stock: ${p.available_stock ?? p.stock}${optionsText}`.slice(0, 80),
      ...(p.image_url && /^https:\/\//i.test(p.image_url) ? { image_url: p.image_url } : {}),
      buttons: [{ title: 'Hifidy / Acheter', payload: `PRODUCT|${p.id}` }, { title: 'Voir photo', payload: `PHOTOS|${p.id}` }, ...(p.product_url && /^https:\/\//i.test(p.product_url) ? [{ type: 'web_url', title: 'Hijery lien', url: p.product_url }] : [])]
    });
  }
  await sendGenericTemplate(psid, elements);
  await sendQuickReplies(psid, 'Afaka misafidy produit ianao na miverina amin’ny menu.', [{ title: 'Menu', payload: 'MAIN_MENU' }, { title: 'Panier', payload: 'CART' }]);
}
async function showQuantityControls(psid, context, requestedQuantity = 1, intro = '') {
  const productId = Number(context.productId);
  const variantId = Number(context.variantId || 0);
  const rows = variantId
    ? await query('SELECT stock,attributes_json FROM product_variants WHERE id=? AND product_id=? AND is_active=1', [variantId, productId])
    : await query('SELECT stock,NULL AS attributes_json FROM products WHERE id=? AND is_active=1', [productId]);
  if (!rows.length) {
    await saveConversation(psid, { state: 'chat', context: {} });
    return sendButtonTemplate(psid, 'Tsy hita intsony ity produit na variante ity.', [
      { title: 'Catalogue', payload: 'CATALOGUE' }, { title: 'Panier', payload: 'CART' }
    ]);
  }
  const stock = Math.max(0, Number(rows[0].stock || 0));
  const cartRows = await query('SELECT COALESCE(SUM(quantity),0) AS quantity FROM carts WHERE psid=? AND product_id=? AND variant_id=?', [psid, productId, variantId]);
  const alreadyInCart = Number(cartRows[0]?.quantity || 0);
  const remaining = Math.max(0, stock - alreadyInCart);
  if (remaining < 1) {
    await saveConversation(psid, { state: 'chat', context: {} });
    return sendButtonTemplate(psid, `Stock: ${stock}. Efa ao anaty panier-nao avokoa ny stock mbola azo vidiana (${alreadyInCart}).`, [
      { title: 'Hijery panier', payload: 'CART' }, { title: 'Catalogue', payload: 'CATALOGUE' }
    ]);
  }
  const quantity = Math.max(1, Math.min(Number(requestedQuantity) || 1, remaining, 99));
  const attributes = rows[0].attributes_json
    ? (typeof rows[0].attributes_json === 'string' ? JSON.parse(rows[0].attributes_json) : rows[0].attributes_json)
    : (context.attributes || {});
  const nextContext = { ...context, productId, variantId, attributes, quantity, maxQuantity: remaining, alreadyInCart };
  const unitPrice = Number(context.unitPrice || 0) || null;
  await saveConversation(psid, { state: 'select_quantity', context: nextContext });
  const productRows = await query('SELECT name,price_display FROM products WHERE id=?', [productId]);
  const name = productRows[0]?.name || 'Produit';
  const detail = Object.entries(attributes).map(([k, v]) => `${k}: ${v}`).join(' • ');
  const price = unitPrice || Number(productRows[0]?.price_display || 0);
  const prefix = intro ? `${intro}\n` : '';
  return sendQuickReplies(psid, `${prefix}${name}${detail ? `\n${detail}` : ''}\nStock total: ${stock} • Efa ao anaty panier: ${alreadyInCart}\nMbola azo vidiana: ${remaining}\n\nSoraty ny quantité (1 hatramin'ny ${remaining}).\nVidiny isanisany: ${price.toLocaleString('fr-FR')} Ar${unitPrice && unitPrice < Number(productRows[0]?.price_display || 0) ? ' (prix négocié)' : ''}. 🤝 Afaka manolotra vidiny ianao (oh: 15 000).`, [{ title: '− 1', payload: 'QTY_DEC' }, { title: '+ 1', payload: 'QTY_INC' }, { title: 'Menu', payload: 'MAIN_MENU' }, { title: 'Panier', payload: 'CART' }]);
}
async function confirmTypedQuantity(psid, context, requestedQuantity) {
  const quantity = Math.max(1, Math.min(Number(requestedQuantity) || 1, Number(context.maxQuantity || 1), 99));
  const productRows = await query('SELECT name,price_display FROM products WHERE id=?', [Number(context.productId)]);
  const name = productRows[0]?.name || 'Produit';
  const attrs = Object.entries(context.attributes || {}).map(([k,v]) => `${k}: ${v}`).join(' • ');
  const nextContext = { ...context, quantity };
  const unitPrice = Number(context.unitPrice || 0) || Number(productRows[0]?.price_display || 0);
  await saveConversation(psid, { state: 'confirm_quantity', context: nextContext });
  const warning = Number(requestedQuantity) > Number(context.maxQuantity || 1) ? `Stock sisa ${context.maxQuantity}; ahena ho ${quantity} ny quantité.\n` : '';
  return sendButtonTemplate(psid, `${warning}Hamarino ny safidinao:\n${name}${attrs ? ` (${attrs})` : ''}\nQuantité: ${quantity}\nTotal: ${(unitPrice * quantity).toLocaleString('fr-FR')} Ar\n\nAmpidirina ao anaty panier ve?`, [
    { title: 'Ajouter au panier', payload: 'QTY_CONFIRM' },
    { title: 'Hanova quantité', payload: 'QTY_CHANGE' },
    { title: 'Annuler', payload: 'QTY_CANCEL' }
  ]);
}
async function askVariant(psid, productId, chosen = {}, photosSent = false) {
  const current = await getConversation(psid);
  const oldContext = parseContext(current);
  const productPriceRows = await query('SELECT price_display FROM products WHERE id=? AND is_active=1', [productId]);
  const carry = oldContext.productId === productId && ['select_variant','select_quantity'].includes(current.state)
    ? oldContext
    : { unitPrice: Number(productPriceRows[0]?.price_display || 0), negotiationRound: 0 };
  if (!photosSent) {
    const names = await query('SELECT name FROM products WHERE id=? AND is_active=1', [productId]);
    if (names.length) await showProductPhotos(psid, productId, names[0].name);
    photosSent = true;
  }
  if (!chosen || Object.keys(chosen).length === 0) {
    const priceRows = await query('SELECT price_display FROM products WHERE id=? AND is_active=1', [productId]);
    if (priceRows.length) await sendText(psid, `🤝 Vidiny affiché: ${Number(priceRows[0].price_display).toLocaleString('fr-FR')} Ar. Afaka mifampiraharaha isika: soraty ny tolotra vidinao (oh: 15 000 Ar), na tohizo amin'ny fisafidianana.`);
  }
  const selection = await getVariantSelection(productId, chosen);
  if (selection.soldOut) return sendText(psid, 'Lany stock avokoa ny variantes amin’ity produit ity amin’izao.');
  if (!selection.hasVariants) {
    const products = await query('SELECT id,name,stock FROM products WHERE id=? AND is_active=1', [productId]);
    if (!products.length || Number(products[0].stock) < 1) return sendText(psid, 'Tsy misy stock intsony ity produit ity.');
    return showQuantityControls(psid, { ...carry, productId, variantId: 0, attributes: {} }, 1);
  }
  if (!selection.complete) {
    await saveConversation(psid, { state: 'select_variant', context: { ...carry, productId, chosen } });
    const replies = selection.options.slice(0, 13).map(value => ({ title: value, payload: `VAR|${productId}|${encodeURIComponent(selection.nextKey)}|${encodeURIComponent(value)}` }));
    if (!replies.length) return sendText(psid, 'Tsy misy safidy manana stock amin’izao.');
    return sendQuickReplies(psid, `Safidio ny ${selection.nextKey} (ireo mbola misy stock ihany):`, replies);
  }
  if (!selection.variant) return sendText(psid, 'Tsy misy stock amin’io combinaison io. Andramo safidy hafa.');
  return showQuantityControls(psid, { ...carry, productId, variantId: selection.variant.id, attributes: selection.variant.attributes }, 1);
}
async function showCart(psid) {
  const items = await getCart(psid);
  if (!items.length) { await sendText(psid, 'Mbola foana ny panier-nao.'); return mainMenu(psid); }
  const lines = items.map(i => {
    const unitPrice = Number(i.unit_price || i.price_display);
    const attrs = Object.entries(i.attributes || {}).map(([k, v]) => `${k}: ${v}`).join(', ');
    return `• ${i.name}${attrs ? ` (${attrs})` : ''} ×${i.quantity} — ${(unitPrice * i.quantity).toLocaleString('fr-FR')} Ar`;
  });
  const total = items.reduce((sum, i) => sum + Number(i.unit_price || i.price_display) * i.quantity, 0);
  await sendButtonTemplate(psid, `Panier-nao:\n${lines.join('\n')}\n\nSous-total: ${total.toLocaleString('fr-FR')} Ar`, [
    { title: 'Commander', payload: 'CHECKOUT' }, { title: 'Foana panier', payload: 'CLEAR_CART' }, { title: 'Catalogue', payload: 'CATALOGUE' }
  ]);
}
async function showDeliveryFees(psid, forCheckout = false) {
  const rates = await query('SELECT id,area,fee FROM delivery_rates WHERE is_active=1 ORDER BY area LIMIT 13');
  if (!rates.length) return sendText(psid, 'Mbola tsy misy frais livraison voasoratra. Mifandraisa amin’ny admin azafady.');
  const rateLines = rates.map(r => `• ${r.area}: ${Number(r.fee).toLocaleString('fr-FR')} Ar`).join('\n');
  await sendQuickReplies(psid, `Frais livraison voasoratra:\n${rateLines}\n\n${forCheckout ? 'Safidio ny faritra handefasana ny commande:' : 'Safidio ny faritra raha hijery ny tarif:'}`, rates.map(r => ({ title: r.area, payload: `AREA|${r.id}|${forCheckout ? 1 : 0}` })));
}
async function showCartAfterOrder(psid) { return mainMenu(psid, 'Miandry fanamarinana paiement ny commande.'); }
async function notifyAdminOrder(orderCode) {
  const adminPsid = process.env.ADMIN_MESSENGER_PSID;
  if (!adminPsid) return;
  const rows = await query(`SELECT o.*,c.full_name,c.phone FROM orders o
    LEFT JOIN customers c ON c.psid=o.psid WHERE o.order_code=? LIMIT 1`, [orderCode]);
  if (!rows.length) return;
  const order = rows[0];
  const items = await query(`SELECT oi.product_name,oi.quantity,oi.unit_price,oi.variant_attributes,p.image_url
    FROM order_items oi LEFT JOIN products p ON p.id=oi.product_id WHERE oi.order_id=? ORDER BY oi.id`, [order.id]);
  const lines = items.map(item => {
    const attrs = item.variant_attributes ? (typeof item.variant_attributes === 'string' ? JSON.parse(item.variant_attributes) : item.variant_attributes) : {};
    return '• ' + item.product_name + ' ×' + item.quantity + (Object.keys(attrs).length ? ' (' + Object.entries(attrs).map(([k,v])=>k+': '+v).join(', ') + ')' : '') + ' — ' + Number(item.unit_price).toLocaleString('fr-FR') + ' Ar';
  }).join('\n');
  const detail = 'COMMANDE PAYÉE — ' + order.order_code + '\nClient: ' + (order.customer_name || order.full_name || '-') +
    '\nTéléphone: ' + (order.phone || '-') + '\nMode: ' + order.delivery_type + '\nAdresse: ' + (order.delivery_address || '-') +
    '\nFrais livraison: ' + Number(order.delivery_fee || 0).toLocaleString('fr-FR') + ' Ar\nTotal payé: ' + Number(order.total).toLocaleString('fr-FR') +
    ' Ar\nArticles:\n' + lines;
  const claim = await query(`UPDATE orders SET admin_notified_at=CURRENT_TIMESTAMP
    WHERE order_code=? AND status='paid' AND delivery_type IN ('delivery','pickup')
      AND delivery_address IS NOT NULL AND delivery_address<>'' AND admin_notified_at IS NULL`, [orderCode]);
  if (!claim.affectedRows) return;
  try {
    await sendText(adminPsid, detail);
    const firstImage = items.find(item => /^https:\/\//i.test(String(item.image_url || '')))?.image_url;
    if (firstImage) await sendImage(adminPsid, firstImage);
  } catch (error) {
    await query('UPDATE orders SET admin_notified_at=NULL WHERE order_code=?', [orderCode]);
    throw error;
  }
}
async function retryPendingMVolaSms(psid, orderCode) {
  const targets = await query("SELECT o.total,o.created_at,c.phone FROM orders o JOIN customers c ON c.psid=o.psid WHERE o.order_code=? AND o.psid=? AND o.status='pending_payment' LIMIT 1", [orderCode, psid]);
  if (!targets.length) return false;
  const targetPhone = String(targets[0].phone || '').replace(/\D/g,'').slice(-9);
  const smsRows = await query("SELECT id,parsed_json,received_at FROM payment_sms WHERE review_status IN ('new','reviewed') AND linked_order_code IS NULL ORDER BY received_at DESC LIMIT 100");
  for (const sms of smsRows) {
    let parsed = sms.parsed_json;
    try { if (typeof parsed === 'string') parsed = JSON.parse(parsed); } catch { continue; }
    if (!parsed || !parsed.reference || Math.round(Number(parsed.amount)) !== Math.round(Number(targets[0].total))) continue;
    const evidenceRows = await query("SELECT extracted_reference FROM payment_evidence WHERE order_code=? AND psid=? AND review_status='awaiting_sms' LIMIT 1", [orderCode, psid]);
    if (!evidenceRows.length) continue;
    const submittedReference = String(evidenceRows[0].extracted_reference || '').trim().toUpperCase();
    const smsReference = String(parsed.reference || '').trim().toUpperCase();
    // If the customer supplied a reference (or OCR read one), it must match the actual SMS.
    if (submittedReference && submittedReference !== smsReference) continue;
    // If OCR could not read a reference, the matcher requires a unique amount + payer phone.
    if (!submittedReference && String(parsed.sender_phone || '').replace(/\D/g,'').slice(-9) !== targetPhone) continue;
    if (new Date(sms.received_at).getTime() < new Date(targets[0].created_at).getTime()) continue;
    const result = await autoMatchMVolaPayment(sms.id, parsed);
    if (!result.matched || result.orderCode !== orderCode || result.psid !== psid) continue;
    await query(`INSERT INTO conversations (psid,handover,state,context_json) VALUES (?,0,'fulfillment_choice',?)
      ON DUPLICATE KEY UPDATE handover=0,state='fulfillment_choice',context_json=VALUES(context_json)`,
      [psid, JSON.stringify({ orderCode })]);
    try { await sendText(psid, `Voamarina automatique ny paiement MVola ho an'ny commande ${orderCode}. Total voaray: ${Number(result.total).toLocaleString('fr-FR')} Ar.`); }
    catch (error) { console.error('[PAYMENT] Paid confirmation message failed:', error.message); }
    try { await sendQuickReplies(psid, 'Efa voaloa ny commande. Safidio azafady ny fomba handraisanao azy:', [
      { title: '🚚 Livraison', payload: 'DELIVERY' },
      { title: '📍 Récupération', payload: 'PICKUP' }
    ]); } catch (error) { console.error('[PAYMENT] Fulfillment choice prompt failed:', error.message); }
    return true;
  }
  return false;
}

async function startCheckout(psid) {
  const cart = await getCart(psid);
  if (!cart.length) return sendText(psid, 'Foana ny panier-nao. Misafidiana produit aloha.');
  const profile = await query('SELECT full_name,phone FROM customers WHERE psid=?', [psid]);
  const customer = profile[0] || {};
  if (!customer.full_name) {
    await saveConversation(psid, { state: 'prepay_name', context: { stage: 'prepayment' } });
    return sendQuickReplies(psid, 'Hamorona commande aloha isika. Mba soraty ny anarana feno handraisana ny commande.', [{ title: 'Annuler', payload: 'CANCEL_STEP' }, { title: 'Menu', payload: 'MAIN_MENU' }]);
  }
  if (!customer.phone) {
    await saveConversation(psid, { state: 'prepay_phone', context: { stage: 'prepayment' } });
    return sendQuickReplies(psid, 'Soraty ny numéro téléphone azo antsoina (034..., 032..., 033... na 038...).', [{ title: 'Annuler', payload: 'CANCEL_STEP' }, { title: 'Menu', payload: 'MAIN_MENU' }]);
  }
  return createOrderAndRequestPayment(psid);
}
async function createOrderAndRequestPayment(psid) {
  try {
    const order = await createPendingOrder(psid, 'pickup', 'À préciser après paiement', 0);
    await saveConversation(psid, { state: 'waiting_payment', context: { orderCode: order.code } });
    const lines = order.items.map(i => '• ' + i.name + ' ×' + i.quantity).join('\n');
    await sendText(psid, 'Récapitulatif commande ' + order.code + ':\n' + lines + '\nTotal à payer: ' + order.total.toLocaleString('fr-FR') + ' Ar.\n' + paymentInstruction(order.total));
    return sendQuickReplies(psid, 'Rehefa vita ny paiement dia alefaso eto ny capture na safidio Référence. Tsy hangataka livraison/retrait aho raha tsy voamarina ny paiement.', [{ title: 'Référence MVola', payload: 'PAYMENT_REFERENCE' }, { title: 'Aide paiement', payload: 'PAYMENT_HELP' }, { title: 'Menu', payload: 'MAIN_MENU' }]);
  } catch (error) { return sendText(psid, error.message); }
}
async function handlePayload(psid, payload, text = '') {
  const convo = await getConversation(psid);
  if (Number(convo.handover) === 1 && payload !== 'BOT_RESUME') {
    return; // Admin humain owns the conversation; do not send repeated bot acknowledgements.
  }
  if (payload.startsWith('LANG_')) {
    const language = payload === 'LANG_FR' ? 'fr' : payload === 'LANG_EN' ? 'en' : 'mg';
    await query('UPDATE customers SET preferred_language=? WHERE psid=?', [language, psid]);
    return mainMenu(psid, language === 'fr' ? 'Langue française enregistrée.' : language === 'en' ? 'English selected.' : 'Voatahiry ny teny Malagasy.');
  }
  if (payload === 'LANGUAGE_MENU') return sendLanguageChoice(psid);
  if (payload === 'CANCEL_STEP') { await saveConversation(psid, { state: 'chat', context: {} }); return mainMenu(psid, 'Nofoanana ilay dingana.'); }
  if (payload === 'PAYMENT_HELP') return sendQuickReplies(psid, 'Alefaso eto ny capture MVola na safidio Référence raha hanoratra ny référence. Porofo iray ihany no ekena. Raha tsy mifanaraka ny SMS dia afaka mangataka fanamarinana amin’ny admin ianao.', [{ title: 'Référence MVola', payload: 'PAYMENT_REFERENCE' }, { title: 'Admin: vérifier', payload: 'PAYMENT_ADMIN_REVIEW' }, { title: 'Menu', payload: 'MAIN_MENU' }]);
  if (payload === 'PAYMENT_REFERENCE') { await saveConversation(psid, { state: 'waiting_payment', context: parseContext(convo) }); return sendQuickReplies(psid, 'Soraty eto ny référence MVola. Aza mandefa capture miaraka aminy.', [{ title: 'Aide paiement', payload: 'PAYMENT_HELP' }, { title: 'Admin: vérifier', payload: 'PAYMENT_ADMIN_REVIEW' }, { title: 'Menu', payload: 'MAIN_MENU' }]); }
  if (payload === 'PAYMENT_ADMIN_REVIEW') {
    const paymentContext = parseContext(convo);
    const orderCode = paymentContext.orderCode;
    if (!orderCode) return sendText(psid, 'Tsy hitako ny commande miandry paiement. Mifandraisa amin’ny admin azafady.');
    const rows = await query("SELECT order_code,total,customer_name,phone FROM orders WHERE order_code=? AND psid=? AND status='pending_payment' LIMIT 1", [orderCode, psid]);
    if (!rows.length) return sendText(psid, 'Tsy misy commande miandry paiement intsony. Raha efa nandoa ianao dia mifandraisa amin’ny admin.');
    const proof = (await query("SELECT evidence_type,extracted_reference,image_url FROM payment_evidence WHERE order_code=? AND psid=? LIMIT 1", [orderCode, psid]))[0] || {};
    await saveConversation(psid, { handover: true, state: 'human', context: { ...paymentContext, paymentReview: true }, startHandover: true });
    const adminPsid = process.env.ADMIN_MESSENGER_PSID;
    if (adminPsid) {
      try {
        await sendText(adminPsid, `🔎 FANAMARINANA PAIEMENT TAKIAN'NY CLIENT\nCommande: ${orderCode}\nClient: ${rows[0].customer_name || '-'}\nTéléphone: ${rows[0].phone || '-'}\nTotal: ${Number(rows[0].total).toLocaleString('fr-FR')} Ar\nPorofo: ${proof.evidence_type || '-'}\nRéférence client/OCR: ${proof.extracted_reference || '-'}\nPSID: ${psid}\nJereo ao amin'ny Dashboard ny SMS sy porofo, dia ampiasao Confirmer manuellement raha voamarina ao amin'ny compte MVola.`);
        if (proof.image_url) await sendImage(adminPsid, proof.image_url);
      } catch (error) { console.error('[PAYMENT ADMIN REVIEW] Admin notification failed:', error.message); }
    }
    return sendText(psid, 'Efa nalefa hojerena amin’ny admin ny paiement-nao. Hiato aloha ny bot mandra-pamalian’ny admin. Aza mandefa référence na capture fanindroany.');
  }
  if (payload === 'WHATSAPP_CONTACT') return sendText(psid, 'Afaka mifandray aminay amin’ny WhatsApp ianao: https://wa.me/261344675687 (034 46 756 87).');
  if (payload === 'BOT_RESUME') { await saveConversation(psid, { handover: false, state: 'chat', context: {} }); await query('UPDATE conversations SET bot_enabled=1 WHERE psid=?', [psid]); return mainMenu(psid, 'Niverina ny Bot Assistance. Inona no ilainao?'); }
  if (payload === 'HUMAN_HANDOVER') {
    await saveConversation(psid, { handover: true, state: 'human', context: {}, startHandover: true });
    const adminPsid = process.env.ADMIN_MESSENGER_PSID;
    if (adminPsid) {
      try {
        const customerRows = await query('SELECT full_name,phone FROM customers WHERE psid=? LIMIT 1', [psid]);
        const customer = customerRows[0] || {};
        const orderRows = await query('SELECT order_code,status,total FROM orders WHERE psid=? ORDER BY created_at DESC LIMIT 1', [psid]);
        const latestOrder = orderRows[0];
        await sendText(adminPsid, `👤 CLIENT MIANGAVY ADMIN HUMAIN\nClient: ${customer.full_name || '-'}\nTéléphone: ${customer.phone || '-'}\nCommande farany: ${latestOrder ? latestOrder.order_code + ' (' + latestOrder.status + ')' : '-'}\nMontant: ${latestOrder ? Number(latestOrder.total || 0).toLocaleString('fr-FR') + ' Ar' : '-'}\nPSID: ${psid}\nSokafy ny resaka ao amin'ny Page Messenger mba hamaliana azy.`);
      } catch (error) { console.error('[HUMAN HANDOVER] Admin notification failed:', error.message); }
    }
    return sendButtonTemplate(psid, 'Eny ary, ampitaina amin’ny admin humain ny resakao. Hiato aloha ny valin’ny bot. Raha tsy misy activité admin mandritra ny 15 minitra dia hiverina ho azy izy.', [{ title: 'Hiverina amin’ny bot', payload: 'BOT_RESUME' }]);
  }
  if (payload === 'GET_STARTED' || payload === 'MAIN_MENU') { await saveConversation(psid, { state: 'chat', context: {} }); return mainMenu(psid); }
  if (payload === 'CATALOGUE') return showProducts(psid);
  if (payload === 'SEARCH_PRODUCT') { await saveConversation(psid, { state: 'search_product', context: {} }); return sendText(psid, 'Soraty ny anarana na teny mamaritra ilay produit tadiavinao. Raha misy lien produit dia azonao alefa koa.'); }
  if (payload === 'CART') return showCart(psid);
  if (payload === 'CLEAR_CART') { await clearCart(psid); await sendText(psid, 'Voafafa ny panier.'); return mainMenu(psid); }
  if (payload === 'CHECKOUT') return startCheckout(psid);
  if (payload === 'DELIVERY_FEES') return showDeliveryFees(psid, false);
  if (payload === 'DELIVERY' && convo.state === 'fulfillment_choice') return showDeliveryFees(psid, true);
  if (payload === 'DELIVERY') return showDeliveryFees(psid, true);
  if (payload === 'PICKUP' && convo.state === 'fulfillment_choice') {
    const context = parseContext(convo);
    await query("UPDATE orders SET delivery_type='pickup',delivery_address=? WHERE order_code=? AND status='paid'", [`Retrait / Pickup — ${PICKUP_ADDRESS}`, context.orderCode]);
    await saveConversation(psid, { state: 'chat', context: {} });
    await sendText(psid, `Voamarina ny retrait ho an'ny commande ${context.orderCode}. Toerana: ${PICKUP_ADDRESS}. Tel: ${PICKUP_PHONE}. Homaninay ny commande.`);
    try { await notifyAdminOrder(context.orderCode); } catch (error) { console.error('[ADMIN ORDER NOTIFY]', error.message); }
    return mainMenu(psid);
  }
  if (payload === 'PICKUP') {
    await sendText(psid, `📍 Toerana fakana commande: ${PICKUP_ADDRESS}\nTel: ${PICKUP_PHONE}`);
    const profile = await query('SELECT full_name,phone FROM customers WHERE psid=?', [psid]);
    const customer = profile[0] || {};
    const context = { deliveryType: 'pickup', area: '', fee: 0, fullName: customer.full_name || '' };
    if (customer.full_name && customer.phone) {
      try {
        const order = await createPendingOrder(psid, 'pickup', 'Retrait / Pickup', 0);
        await saveConversation(psid, { state: 'chat', context: {} });
        await sendText(psid, `Commande ${order.code} — ${order.total.toLocaleString('fr-FR')} Ar.\n${paymentInstruction(order.total)}\nStatut: EN ATTENTE DE PAIEMENT.`);
        return showCartAfterOrder(psid);
      } catch (e) { return sendText(psid, e.message); }
    }
    await saveConversation(psid, { state: customer.full_name ? 'checkout_phone' : 'checkout_name', context });
    return sendText(psid, customer.full_name ? 'Soraty ny numéro téléphone azo antsoina.' : 'Mba soraty ny anarana feno handraisana ny commande.');
  }
  if (payload.startsWith('PRODUCT|')) return askVariant(psid, Number(payload.split('|')[1]), {}, false);
  if (payload.startsWith('PHOTOS|')) {
    const productId = Number(payload.split('|')[1]);
    const rows = await query('SELECT name FROM products WHERE id=? AND is_active=1', [productId]);
    if (!rows.length) return sendText(psid, 'Tsy hita intsony ilay produit.');
    return showProductPhotos(psid, productId, rows[0].name);
  }
  if (payload.startsWith('VAR|')) {
    const [, productId, key, value] = payload.split('|');
    const context = parseContext(convo);
    const chosen = { ...(context.chosen || {}), [decodeURIComponent(key)]: decodeURIComponent(value) };
    return askVariant(psid, Number(productId), chosen, true);
  }
  if (payload.startsWith('QTY|')) {
    // Compatibilité avec les anciens quick replies de quantité.
    const [, productId, variantId, quantity] = payload.split('|');
    return showQuantityControls(psid, { productId: Number(productId), variantId: Number(variantId), attributes: {} }, Number(quantity));
  }
  if (payload === 'QTY_INC' || payload === 'QTY_DEC') {
    const context = parseContext(convo);
    if (convo.state !== 'select_quantity' || !context.productId) return mainMenu(psid, 'Tapitra ilay safidy teo. Safidio indray ny produit azafady.');
    const next = Number(context.quantity || 1) + (payload === 'QTY_INC' ? 1 : -1);
    return showQuantityControls(psid, context, next);
  }
  if (payload === 'QTY_CHANGE') {
    const context = parseContext(convo);
    if (!context.productId) return mainMenu(psid, 'Tsy misy quantité ovaina.');
    return showQuantityControls(psid, context, Number(context.quantity || 1), 'Azonao ovaina ny quantité.');
  }
  if (payload === 'QTY_CANCEL') {
    await saveConversation(psid, { state: 'chat', context: {} });
    return sendButtonTemplate(psid, 'Nofoanana ny fisafidianana quantité. Tsy mbola nampidirina tao anaty panier ilay produit.', [
      { title: 'Catalogue', payload: 'CATALOGUE' }, { title: 'Hijery panier', payload: 'CART' }, { title: 'Menu', payload: 'MAIN_MENU' }
    ]);
  }
  if (payload === 'QTY_CONFIRM') {
    const context = parseContext(convo);
    if (convo.state !== 'confirm_quantity' || !context.productId) return mainMenu(psid, 'Tsy misy quantité miandry fanamafisana. Safidio indray ny produit.');
    const quantity = Number(context.quantity || 1);
    try {
      const added = await addToCart(psid, Number(context.productId), quantity, Number(context.variantId || 0), Number(context.unitPrice || 0) || null);
      const attrs = Object.entries(added.attributes || context.attributes || {}).map(([k, v]) => `${k}: ${v}`).join(' • ');
      await saveConversation(psid, { state: 'chat', context: {} });
      await sendText(psid, `${added.name}${attrs ? ` (${attrs})` : ''} ×${quantity} nampidirina tao anaty panier.`);
      return showCart(psid);
    } catch (e) {
      return showQuantityControls(psid, context, quantity, `Tsy afaka nampiditra azy: ${e.message}. Havaozina araka ny stock ankehitriny ny safidy.`);
    }
  }
  if (payload.startsWith('AREA|')) {
    const [, rawId, checkoutFlag] = payload.split('|');
    const rows = await query('SELECT id,area,fee FROM delivery_rates WHERE id=? AND is_active=1', [Number(rawId)]);
    if (!rows.length) return sendText(psid, 'Tsy hita intsony io faritra io.');
    if (checkoutFlag !== '1') { await sendText(psid, `Frais livraison ${rows[0].area}: ${Number(rows[0].fee).toLocaleString('fr-FR')} Ar.`); return mainMenu(psid); }
    const fulfillmentContext = parseContext(convo);
    if (convo.state === 'fulfillment_choice' && fulfillmentContext.orderCode) {
      await saveConversation(psid, { state: 'fulfillment_address', context: { orderCode: fulfillmentContext.orderCode, area: rows[0].area, fee: Number(rows[0].fee) } });
      return sendText(psid, `Frais livraison ${rows[0].area}: ${Number(rows[0].fee).toLocaleString('fr-FR')} Ar. Soraty ny adresse exacte handefasana ny commande ${fulfillmentContext.orderCode}.`);
    }
    const profile = await query('SELECT full_name,phone FROM customers WHERE psid=?', [psid]);
    const customer = profile[0] || {};
    const context = { deliveryType: 'delivery', area: rows[0].area, fee: Number(rows[0].fee), fullName: customer.full_name || '' };
    if (customer.full_name && customer.phone) {
      await saveConversation(psid, { state: 'checkout_address', context });
      return sendText(psid, `Frais livraison ${rows[0].area}: ${Number(rows[0].fee).toLocaleString('fr-FR')} Ar. Adresse voatahiry teo aloha: ${customer.delivery_address || 'tsy mbola misy'}. Soraty ny adresse exacte handefasana ity commande ity.`);
    }
    await saveConversation(psid, { state: customer.full_name ? 'checkout_phone' : 'checkout_name', context });
    return sendText(psid, customer.full_name ? `Frais livraison ${rows[0].area}: ${Number(rows[0].fee).toLocaleString('fr-FR')} Ar. Soraty ny numéro téléphone azo antsoina.` : `Frais livraison ${rows[0].area}: ${Number(rows[0].fee).toLocaleString('fr-FR')} Ar. Mba soraty ny anarana feno an'ny mpandray.`);
  }
  return sendText(psid, 'Tsy azoko ilay safidy. Andramo indray ny menu.');
}
async function resendVariantChoices(psid, context) {
  const selection = await getVariantSelection(context.productId, context.chosen || {});
  if (selection.soldOut) return sendText(psid, 'Lany stock avokoa amin’ity produit ity.');
  if (selection.nextKey && selection.options.length) {
    return sendQuickReplies(psid, `Safidio ny ${selection.nextKey} (ireo mbola misy stock ihany):`,
      selection.options.slice(0, 13).map(value => ({ title: value, payload: `VAR|${context.productId}|${encodeURIComponent(selection.nextKey)}|${encodeURIComponent(value)}` })));
  }
  if (selection.complete && selection.variant) {
    return showQuantityControls(psid, { ...context, variantId: selection.variant.id, attributes: selection.variant.attributes }, 1);
  }
  return sendText(psid, 'Tohizo ny fisafidianana ao amin’ny menu.');
}
async function handleText(psid, text) {
  const message = String(text || '').trim();
  const convo = await getConversation(psid);
  if (/^(bot|reprendre|hiverina amin'ny bot)$/i.test(message)) return handlePayload(psid, 'BOT_RESUME');
  if (/admin|humain|responsable/i.test(message)) return handlePayload(psid, 'HUMAN_HANDOVER');
  if (Number(convo.handover) === 1) return; // Silence while the human admin is handling the chat.
  const context = parseContext(convo);
  const suppliedUrl = message.match(/https?:\/\/[^\s]+/i)?.[0];
  if (suppliedUrl) {
    const exact = await listProducts(suppliedUrl);
    if (exact.length) return showProducts(psid, suppliedUrl);
    try {
      const linkInfo = await extractPublicProductLinkText(suppliedUrl);
      const catalogue = await listCatalogueForMatching();
      const matched = await matchCatalogueProductsFromText(linkInfo.text + '\\nLien: ' + suppliedUrl, catalogue);
      const ids = Array.isArray(matched.product_ids) ? matched.product_ids.map(Number) : [];
      const valid = ids.map(id => catalogue.find(p => Number(p.id) === id)).filter(Boolean);
      if (valid.length) {
        await sendText(psid, '🔎 Nohadihadiana ilay lien. Ireto ny produit mifandraika hitako ao amin’ny catalogue:');
        for (const p of valid.slice(0,3)) await showProducts(psid, p.name);
        return;
      }
    } catch (error) { console.warn('[PRODUCT LINK MATCH]', error.message); }
    return sendText(psid, "Voaray ilay lien, saingy tsy azo vakina na tsy nahitana produit mifanaraka aminy ao amin’ny catalogue. Raha publication Facebook tsy public ilay izy dia alefaso eto koa ny capture/sary na soraty ny anaran’ilay entana.");
  }

  if (convo.state === 'prepay_name') {
    if (message.length < 2) return sendQuickReplies(psid, 'Ampidiro azafady ny anarana feno.', [{ title: 'Annuler', payload: 'CANCEL_STEP' }, { title: 'Menu', payload: 'MAIN_MENU' }]);
    await query('UPDATE customers SET full_name=? WHERE psid=?', [message, psid]);
    const rows = await query('SELECT phone FROM customers WHERE psid=?', [psid]);
    if (!rows[0]?.phone) {
      await saveConversation(psid, { state: 'prepay_phone', context });
      return sendText(psid, 'Soraty ny numéro téléphone azo antsoina (034..., 032..., 033... na 038...).');
    }
    return createOrderAndRequestPayment(psid);
  }
  if (convo.state === 'prepay_phone') {
    const phone = message.replace(/[\s-]/g, '');
    if (!/^\+?\d{9,15}$/.test(phone)) return sendText(psid, 'Numéro téléphone tsy mety. Avereno azafady (oh: 0341234567).');
    await query('UPDATE customers SET phone=? WHERE psid=?', [phone, psid]);
    return createOrderAndRequestPayment(psid);
  }
  if (convo.state === 'fulfillment_choice') {
    if (/livraison|delivery/i.test(message)) return handlePayload(psid, 'DELIVERY');
    if (/retrait|récupération|recuperation|pickup/i.test(message)) return handlePayload(psid, 'PICKUP');
    return sendQuickReplies(psid, 'Safidio azafady ny fomba handraisanao ny commande:', [
      { title: '🚚 Livraison', payload: 'DELIVERY' },
      { title: '📍 Récupération / Pickup', payload: 'PICKUP' }
    ]);
  }
  if (convo.state === 'waiting_payment') {
    const reference = message.replace(/^ref(?:erence)?\s*[:#-]?\s*/i, '').trim().toUpperCase();
    if (!/^[A-Z0-9-]{6,80}$/.test(reference)) {
      return sendText(psid, 'Safidio porofo iray ihany: alefaso capture paiement, na soraty eto ny référence MVola. Tsy mila mandefa azy roa.');
    }
    const pending = await query("SELECT order_code FROM orders WHERE order_code=? AND psid=? AND status='pending_payment' LIMIT 1", [context.orderCode, psid]);
    if (!pending.length) return sendText(psid, 'Tsy misy commande miandry paiement mifanaraka amin’ity resaka ity. Antsoy ny admin raha mila fanampiana.');
    const existing = await query("SELECT id FROM payment_evidence WHERE order_code=? LIMIT 1", [pending[0].order_code]);
    if (existing.length) return sendText(psid, 'Efa voaray ny porofo iray ho an’ity commande ity. Tsy azo soloina na ampiasaina amin’ny commande hafa intsony.');
    try {
      await query("INSERT INTO payment_evidence (psid,order_code,evidence_type,extracted_reference,review_status) VALUES (?,?,'reference',?,'awaiting_sms')", [psid,pending[0].order_code,reference]);
      if (await retryPendingMVolaSms(psid, pending[0].order_code)) return;
      return sendQuickReplies(psid, `Voaray ny référence ${reference} ho an’ny commande ${pending[0].order_code}. Miandry ny SMS MVola tena izy izahay; rehefa mifanaraka dia ho PAYÉ ho azy ny commande.`, [{ title: 'Admin: vérifier', payload: 'PAYMENT_ADMIN_REVIEW' }, { title: 'Aide paiement', payload: 'PAYMENT_HELP' }, { title: 'Menu', payload: 'MAIN_MENU' }]);
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') return sendText(psid, 'Efa nampiasaina tamin’ny commande hafa io référence io ka tsy azo ekena intsony.');
      throw error;
    }
  }
  if (convo.state === 'fulfillment_address') {
    if (message.length < 8) return sendQuickReplies(psid, 'Ampidiro ny adresse exacte: trano/fokontany, quartier, commune ary repère akaiky.', [{ title: 'Annuler', payload: 'CANCEL_STEP' }, { title: 'Menu', payload: 'MAIN_MENU' }]);
    const orderCode = context.orderCode;
    await query("UPDATE orders SET delivery_type='delivery',delivery_address=?,delivery_fee=? WHERE order_code=? AND status='paid'", [`${context.area}: ${message}`, Number(context.fee||0), orderCode]);
    await saveConversation(psid, { state: 'chat', context: {} });
    await sendText(psid, `Voaray ny adresse. Frais livraison: ${Number(context.fee||0).toLocaleString('fr-FR')} Ar. Ny commande ${orderCode} dia efa voaloa ary halamina.`);
    try { await notifyAdminOrder(orderCode); } catch (error) { console.error('[ADMIN ORDER NOTIFY]', error.message); }
    return mainMenu(psid);
  }
  if (convo.state === 'checkout_name') {
    const fullName = message.trim();
    if (fullName.length < 2) return sendText(psid, 'Ampidiro azafady ny anarana feno.');
    await query('UPDATE customers SET full_name=? WHERE psid=?', [fullName, psid]);
    await saveConversation(psid, { state: 'checkout_phone', context: { ...context, fullName } });
    return sendText(psid, 'Soraty ny numéro téléphone azo antsoina (034..., 032..., 033... na 038...).');
  }
  if (convo.state === 'checkout_phone') {
    const phone = message.replace(/[\s-]/g, '');
    if (!/^\+?\d{9,15}$/.test(phone)) return sendText(psid, 'Numéro téléphone tsy mety. Avereno azafady (oh: 0341234567).');
    await query('UPDATE customers SET phone=? WHERE psid=?', [phone, psid]);
    if (context.deliveryType === 'pickup') {
      try {
        const order = await createPendingOrder(psid, 'pickup', 'Retrait / Pickup', 0);
        await saveConversation(psid, { state: 'chat', context: {} });
        await sendText(psid, `Commande ${order.code} — ${order.total.toLocaleString('fr-FR')} Ar.\n${paymentInstruction(order.total)}\nStatut: EN ATTENTE DE PAIEMENT.`);
        return showCartAfterOrder(psid);
      } catch (e) { return sendText(psid, e.message); }
    }
    await saveConversation(psid, { state: 'checkout_address', context });
    return sendQuickReplies(psid, 'Soraty ny adresse exacte de livraison: trano/fokontany, quartier, commune, repère na toerana akaiky.', [{ title: 'Annuler', payload: 'CANCEL_STEP' }, { title: 'Menu', payload: 'MAIN_MENU' }]);
  }
  if (convo.state === 'checkout_address') {
    const address = message.trim();
    if (address.length < 8) return sendQuickReplies(psid, 'Mbola fohy loatra ny adresse. Ampidiro ny trano, fokontany/quartier, commune ary repère akaiky.', [{ title: 'Annuler', payload: 'CANCEL_STEP' }, { title: 'Menu', payload: 'MAIN_MENU' }]);
    try {
      await query('UPDATE customers SET delivery_address=? WHERE psid=?', [address, psid]);
      const order = await createPendingOrder(psid, 'delivery', `${context.area}: ${address}`, Number(context.fee || 0));
      await saveConversation(psid, { state: 'chat', context: {} });
      await sendText(psid, `Commande ${order.code} — Total: ${order.total.toLocaleString('fr-FR')} Ar (livraison: ${order.fee.toLocaleString('fr-FR')} Ar).\n${paymentInstruction(order.total)}\nStatut: EN ATTENTE DE PAIEMENT.`);
      return mainMenu(psid);
    } catch (e) { return sendText(psid, e.message); }
  }
  if (convo.state === 'search_product') {
    await saveConversation(psid, { state: 'chat', context: {} });
    const found = await listProducts(message);
    if (found.length) return showProducts(psid, message);
    const catalogue = await listProducts();
    try {
      const matched = await matchCatalogueProductsFromText(message, catalogue);
      const ids = Array.isArray(matched.product_ids) ? matched.product_ids.map(Number) : [];
      const valid = ids.map(id => catalogue.find(p => Number(p.id) === id)).filter(Boolean);
      if (valid.length) {
        await sendText(psid, '🔎 Ireto ny produit tena akaiky ny zavatra tadiavinao:');
        for (const p of valid.slice(0,3)) await showProducts(psid, p.name);
        return;
      }
    } catch (error) { console.warn('[PRODUCT KEYWORD MATCH]', error.message); }
    return mainMenu(psid, 'Tsy mbola nahita produit mifanaraka amin’izany aho. Andramo teny hafa, na alefaso ny sariny/lien.');

  }
  // Price negotiation: first low offer receives a 90% counter; second offer gets the configured floor as final price.
  if ((convo.state === 'select_variant' || convo.state === 'select_quantity') && context.productId && /^\d[\d .]*(?:\s*(?:ar|ariary))?$/i.test(message)) {
    const offered = Number(message.replace(/\D/g, ''));
    if (offered >= 1000) {
      const rows = await query('SELECT name,price_display,price_minimum FROM products WHERE id=? AND is_active=1', [context.productId]);
      if (!rows.length) return sendText(psid, 'Tsy hita intsony ilay produit.');
      const displayed = Number(rows[0].price_display || 0);
      const floor = Number(rows[0].price_minimum || 0) > 0 ? Math.min(displayed, Number(rows[0].price_minimum)) : displayed;
      if (offered >= displayed) {
        const accepted = Math.max(floor, Math.min(offered, displayed));
        const next = { ...context, unitPrice: accepted, negotiationRound: 2 };
        await saveConversation(psid, { state: convo.state, context: next });
        await sendText(psid, `Ekena ny tolotrao ${accepted.toLocaleString('fr-FR')} Ar. Vidiny nifanarahana: ${accepted.toLocaleString('fr-FR')} Ar.`);
        if (convo.state === 'select_quantity') return showQuantityControls(psid, next, Number(context.quantity || 1));
        return resendVariantChoices(psid, next);
      }
      if (offered < floor) {
        const round = Number(context.negotiationRound || 0);
        if (round === 0) {
          const counter = Math.max(floor, Math.round((displayed * 0.9) / 500) * 500);
          const next = { ...context, negotiationRound: 1, lastOffer: offered, lastCounter: counter, unitPrice: displayed };
          await saveConversation(psid, { state: convo.state, context: next });
          await sendText(psid, `Misaotra tamin'ny tolotra ${offered.toLocaleString('fr-FR')} Ar. Afaka mampidina azy ho ${counter.toLocaleString('fr-FR')} Ar aho. Mbola afaka manolotra indray ianao.`);
          return resendVariantChoices(psid, next);
        }
        const next = { ...context, unitPrice: floor, negotiationRound: 2, finalPrice: true };
        await saveConversation(psid, { state: convo.state, context: next });
        await sendText(psid, `Ny vidiny farany ambany dia ${floor.toLocaleString('fr-FR')} Ar. ${floor.toLocaleString('fr-FR')} Ar fix. Tsy afaka midina ambany intsony.`);
        if (convo.state === 'select_quantity') return showQuantityControls(psid, next, Number(context.quantity || 1));
        return resendVariantChoices(psid, next);
      }
      const next = { ...context, unitPrice: offered, negotiationRound: 2 };
      await saveConversation(psid, { state: convo.state, context: next });
      await sendText(psid, `Ekena ny ${offered.toLocaleString('fr-FR')} Ar. Prix convenu: ${offered.toLocaleString('fr-FR')} Ar.`);
      if (convo.state === 'select_quantity') return showQuantityControls(psid, next, Number(context.quantity || 1));
      return resendVariantChoices(psid, next);
    }
  }
  if (convo.state === 'select_variant' && context.productId) {
    const selection = await getVariantSelection(context.productId, context.chosen || {});
    const productRows = await query('SELECT id,name,description,price_display FROM products WHERE id=?', [context.productId]);
    if (selection.nextKey && selection.options.length) {
      const options = selection.options;
      const typed = options.find(value => String(value).toLocaleLowerCase() === message.toLocaleLowerCase());
      if (typed) return askVariant(psid, context.productId, { ...(context.chosen || {}), [selection.nextKey]: typed });
      try {
        const help = await answerWithGemini({ message: `Manontany fanampiana ny client amin'ny fisafidianana ${selection.nextKey} ho an'ny ${productRows[0]?.name || 'produit'}. Ireto ihany no safidy tena misy stock: ${options.join(', ')}. Hazavao amin'ny fomba tsotra fa tokony hifidy iray amin'ireo izy; aza manampy safidy hafa. Hafatry ny client: ${message}`, products: productRows });
        await sendText(psid, help);
      } catch { await sendText(psid, `Ireto ihany no ${selection.nextKey} mbola misy stock. Safidio izay tianao.`); }
      return sendQuickReplies(psid, `Safidio ny ${selection.nextKey}:`, options.slice(0, 13).map(value => ({ title: value, payload: `VAR|${context.productId}|${encodeURIComponent(selection.nextKey)}|${encodeURIComponent(value)}` })));
    }
  }
  if (convo.state === 'select_quantity' && context.productId) {
    if (/^\d+$/.test(message)) {
      const requested = Number(message);
      if (requested < 1) return sendText(psid, 'Ampidiro isa manomboka amin’ny 1.');
      return confirmTypedQuantity(psid, context, requested);
    }
    try {
      const help = await answerWithGemini({
        message: `Manampia client izay eo amin'ny fisafidianana quantité. Lazao fa stock sisa azo ampiana dia ${context.maxQuantity || 'voamarina amin’ny fotoana ankehitriny'}; efa ao anaty panier ${context.alreadyInCart || 0}. Afaka manoratra ny isan'ny entana tiany izy; rehefa avy eo dia hiseho ny fanamafisana Ajouter au panier, Hanova quantité na Annuler. Aza milaza stock hafa. Hafatra: ${message}`,
        products: []
      });
      await sendText(psid, help);
    } catch {
      await sendText(psid, "Soraty ny isan’ny entana tianao. Rehefa avy eo dia afaka manamarina, manova quantité na manafoana ianao.");
    }
    return showQuantityControls(psid, context, Number(context.quantity || 1));
  }
  if (/^(menu|salama|bonjour|hi|hello)$/i.test(message)) return mainMenu(psid);
  if (/^(commander|commande|checkout|passer commande)$/i.test(message)) return startCheckout(psid);
  if (/^(voir panier|hijery panier|panier|cart)$/i.test(message)) return showCart(psid);
  if (/^(catalogue|catalog|produits?)$/i.test(message)) return showProducts(psid);
  // Handle menu labels even when Messenger sends them as plain text instead of postbacks.
  if (/^(livraison|delivery)$/i.test(message)) return showDeliveryFees(psid, true);
  if (/^(retrait|pickup|retrait \/ pickup)$/i.test(message)) return handlePayload(psid, 'PICKUP');
  if (/admin|humain|responsable/i.test(message)) return handlePayload(psid, 'HUMAN_HANDOVER');
  // Exact product link or product-name search.
  const products = await listProducts(message);
  if (products.length && (message.length > 2)) return showProducts(psid, message);
  const all = await listProducts();
  try {
    const reply = await answerWithGemini({ message, products: all });
    await sendText(psid, reply);
    return sendQuickReplies(psid, 'Afaka misafidy amin’ireto koa ianao:', MAIN_MENU);
  } catch (error) {
    console.error('[BOT FLOW] AI providers failed:', error.message);
    return sendText(psid, 'Miala tsiny fa sahirana vetivety ny assistant. Azonao ampiasaina ny bokotra/menu eto ambany.').then(() => mainMenu(psid));
  }
}
async function handleMessengerEvent(psid, event) {
  const customer = await ensureCustomer(psid);
  const incomingPayload = event.postback?.payload || event.message?.quick_reply?.payload || '';
  const rawText = String(event.message?.text || '').trim();
  const incomingText = rawText.toLowerCase();
  let currentConversation = await getConversation(psid);

  // Explicit per-customer AI activation/deactivation commands work even while the bot is off.
  if (/^(?:\/bot|!bot)$/i.test(rawText)) {
    await saveConversation(psid, { handover: false, state: 'chat', context: {} });
    await query('UPDATE conversations SET bot_enabled=1 WHERE psid=?', [psid]);
    currentConversation = await getConversation(psid);
    if (!customer?.preferred_language) return sendLanguageChoice(psid);
    return mainMenu(psid, '🤖 Efa mandeha ny Assistant AI. Inona no azoko anampiana anao?');
  }
  if (/^!stop$/i.test(rawText)) {
    await saveConversation(psid, { handover: false, state: 'chat', context: {} });
    await query('UPDATE conversations SET bot_enabled=0 WHERE psid=?', [psid]);
    return sendText(psid, '⏸️ Najanona ny bot. Afaka mamaly anao mivantana ny admin. Raha te hampandeha azy indray ianao dia soraty hoe /bot.');
  }
  if (/^!admin$/i.test(rawText)) return handlePayload(psid, 'HUMAN_HANDOVER');

  // Send the usage instructions once, on the customer's first inbound message.
  if (!Number(currentConversation.welcome_sent || 0)) {
    await saveConversation(psid, { state: 'chat', context: {} });
    await query('UPDATE conversations SET welcome_sent=1 WHERE psid=?', [psid]);
    return sendText(psid, '👋 Tongasoa eto amin’ny pejinay!\n\n🤖 Raha hampiasa ny Assistant AI dia soraty: !bot\n⏸️ Raha hampiato azy: !stop\n👤 Raha mila mpikarakara mivantana: !admin\n\nRaha tsy miantso ny bot ianao dia tsy hamaly automatique izy; afaka mamaly anao mivantana ny admin.');
  }

  currentConversation = await getConversation(psid);
  if (Number(currentConversation.handover) === 1 && incomingPayload !== 'BOT_RESUME') return;
  if (!Number(currentConversation.bot_enabled || 0) && incomingPayload !== 'BOT_RESUME') return;
  if (!customer?.preferred_language && !String(incomingPayload).startsWith('LANG_')) return sendLanguageChoice(psid);
  if (event.postback?.payload) return handlePayload(psid, String(event.postback.payload));
  const quickPayload = event.message?.quick_reply?.payload;
  if (quickPayload) return handlePayload(psid, String(quickPayload), event.message?.text || '');
  if (event.message?.attachments?.length) {
    const attachment = event.message.attachments[0];
    if (attachment.type === 'image' && attachment.payload?.url) {
      const convo = await getConversation(psid);
      const paymentContext = parseContext(convo);
      const pending = await query("SELECT order_code,total FROM orders WHERE order_code=? AND psid=? AND status='pending_payment' LIMIT 1", [paymentContext.orderCode || '', psid]);
      if (pending.length && convo.state === 'waiting_payment') {
        try {
          const alreadySubmitted = await query("SELECT id FROM payment_evidence WHERE order_code=? LIMIT 1", [pending[0].order_code]);
          if (alreadySubmitted.length) return sendText(psid, 'Efa voaray ny porofo iray ho an’ity commande ity. Tsy mila mandefa capture sy référence miaraka; iray ihany no ekena.');

          // Always retain the customer's screenshot as evidence, even if OCR is unavailable.
          let evidence = { amount: null, reference: null, payer_name: null, payer_phone: null, uncertain: [] };
          let ocrError = null;
          try {
            const raw = await extractPaymentEvidenceFromImage(attachment.payload.url, event.message.text || '');
            const cleaned = String(raw).replace(/^\`\`\`json\s*/i, '').replace(/\`\`\`\s*$/, '').trim();
            const match = cleaned.match(/\{[\s\S]*\}/);
            evidence = JSON.parse(match ? match[0] : cleaned);
          } catch (error) {
            ocrError = error.message || 'OCR unavailable';
            evidence.uncertain = [ocrError];
            console.warn('[PAYMENT OCR] Screenshot retained without OCR:', ocrError);
          }
          const amount = Number(evidence.amount);
          const reference = evidence.reference == null ? null : String(evidence.reference).trim().toUpperCase();
          const imageResponse = await fetch(attachment.payload.url, { signal: AbortSignal.timeout(20000) });
          if (!imageResponse.ok) throw new Error('Tsy afaka naka ny capture mba hanamarinana raha efa nampiasaina.');
          const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());
          if (!imageBuffer.length || imageBuffer.length > 10 * 1024 * 1024) throw new Error('Capture tsy mety na lehibe loatra.');
          const imageFingerprint = crypto.createHash('sha256').update(imageBuffer).digest('hex');
          await query(`INSERT INTO payment_evidence
            (psid,order_code,evidence_type,image_url,image_fingerprint,extracted_amount,extracted_reference,extracted_payer,extracted_phone,raw_json,review_status)
            VALUES (?,?,'capture',?,?,?,?,?,?,?, 'awaiting_sms')`,
            [psid,pending[0].order_code,attachment.payload.url,imageFingerprint,
              Number.isFinite(amount)&&amount>0?amount:null,reference,
              evidence.payer_name||null,evidence.payer_phone||null,JSON.stringify({ ...evidence, ocr_error: ocrError })]);
          if (await retryPendingMVolaSms(psid, pending[0].order_code)) return;
          const amountText = Number.isFinite(amount)&&amount>0 ? amount.toLocaleString('fr-FR')+' Ar' : 'tsy voavaky mazava';
          const ocrText = ocrError ? ' Tsy nahavaky tsara ny OCR ka voatahiry hojerena manuel ilay capture.' : '';
          return sendQuickReplies(psid, `Voaray ny capture iray ho an’ny commande ${pending[0].order_code}. OCR: montant ${amountText}; référence ${reference || 'tsy hita'}.${ocrText} Miandry ny SMS MVola tena izy izahay.`, [{ title: 'Admin: vérifier', payload: 'PAYMENT_ADMIN_REVIEW' }, { title: 'Menu', payload: 'MAIN_MENU' }]);
        } catch (error) {
          console.warn('[PAYMENT OCR] Screenshot processing failed:', error.message);
          if (error.code === 'ER_DUP_ENTRY') return sendText(psid, 'Efa nampiasaina tamin’ny commande hafa io capture na référence io, na efa nandefa porofo ho an’ity commande ity ianao. Tsy azo ampiasaina fanindroany.');
          return sendQuickReplies(psid, 'Tsy voatahiry ilay capture. Andramo indray ny sary na soraty ny référence MVola. Raha mbola tsy mety dia mangataha fanamarinana amin’ny admin.', [{ title: 'Référence MVola', payload: 'PAYMENT_REFERENCE' }, { title: 'Admin: vérifier', payload: 'PAYMENT_ADMIN_REVIEW' }]);
        }
      }
      try {
        const products = await listCatalogueForMatching();
        for (const product of products) {
          const variants = await query('SELECT attributes_json FROM product_variants WHERE product_id=? AND is_active=1 AND stock>0 LIMIT 12', [product.id]);
          product.match_attributes = variants.map(v => {
            const attrs = typeof v.attributes_json === 'string' ? JSON.parse(v.attributes_json) : v.attributes_json;
            return Object.values(attrs || {}).join('/');
          }).filter(Boolean).join(', ');
        }
        const raw = await analyzeImageWithFallback(attachment.payload.url, products, event.message.text || '');
        const cleaned = String(raw).replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
        const match = cleaned.match(/\{[\s\S]*\}/);
        const data = match ? JSON.parse(match[0]) : {};
        const ids = Array.isArray(data.product_ids) ? data.product_ids.map(Number) : [Number(data.product_id)].filter(Boolean);
        const matched = ids.map(id => products.find(p => Number(p.id) === id)).filter(Boolean);
        if (matched.length) {
          await sendText(psid, `📸 Nampitaha ny sary tamin'ny catalogue aho. Ireto ny ${matched.length} produit tena akaiky hitako:`);
          for (const product of matched.slice(0,3)) await showProducts(psid, product.name);
          return;
        }
        await sendText(psid, 'Voaray ny sary, fa tsy mbola nahita produit tena mifanaraka ao amin’ny catalogue aho. Andramo sary mazava kokoa na ampio teny fanazavana.');
        return;
      } catch (error) {
        console.warn('[BOT FLOW] Image matching failed:', error.message);
        return sendText(psid, 'Voaray ny sarinao fa tsy afaka namantatra azy aho amin’izao. Azonao soratana ny anaran’ilay produit na ny antsipiriany tadiavinao.');
      }
    }
    if (attachment.type === 'fallback') {
      const sharedText = String(event.message.text || '').trim();
      const sharedUrl = (sharedText.match(/https?:\/\/[^\s]+/i)?.[0] || attachment.payload?.url || '').replace(/[),.!?]+$/, '');
      if (sharedUrl) return handleText(psid, sharedUrl);
      return sendText(psid, 'Voaray ny lien na attachment. Raha publication tsy public ilay izy dia alefaso ny capture/sary na soraty ny anarana/mot-clé.');
    }
  }
  if (event.message?.text) return handleText(psid, event.message.text);
  return mainMenu(psid);
}
module.exports = { handleMessengerEvent, mainMenu, getConversation, saveConversation, HANDOVER_TIMEOUT_MS };
