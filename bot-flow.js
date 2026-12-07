const { query } = require('./db');
const PAYMENT_ACCOUNT = require('./services/payment/payment-account');
const { answerWithGemini, analyzeImageWithFallback } = require('./gemini');
const { listProducts, getVariantSelection, addToCart, getCart, clearCart, createPendingOrder } = require('./commerce');
const { sendText, sendImage, sendQuickReplies, sendGenericTemplate, sendButtonTemplate } = require('./messenger');

async function notifyAdmin(text, imageUrl = '') {
  const adminPsid = process.env.ADMIN_MESSENGER_PSID;
  if (!adminPsid) { console.warn('[ORDER] ADMIN_MESSENGER_PSID not configured'); return; }
  await sendText(adminPsid, text);
  if (imageUrl) await sendImage(adminPsid, imageUrl);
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
  const row = rows[0] || { handover: 0, state: 'chat', context_json: null };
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
    mg: ['🔎 Mitady produit','🛍️ Catalogue','🛒 Panier','📦 Commander','🚚 Livraison','👤 Admin humain'],
    fr: ['🔎 Chercher un produit','🛍️ Catalogue','🛒 Panier','📦 Commander','🚚 Livraison','👤 Admin humain'],
    en: ['🔎 Find a product','🛍️ Catalogue','🛒 Cart','📦 Checkout','🚚 Delivery','👤 Human support']
  };
  const labels = menus[language] || menus.mg;
  const payloads = ['SEARCH_PRODUCT','CATALOGUE','CART','CHECKOUT','DELIVERY_FEES','HUMAN_HANDOVER','LANGUAGE_MENU'];
  const defaultText = language === 'fr' ? 'Bienvenue ! Que souhaitez-vous faire ?' : language === 'en' ? 'Welcome! What would you like to do?' : 'Tongasoa! Inona no tianao hatao?';
  return sendQuickReplies(psid, `${text || defaultText}\n\n📍 Retrait: ${PICKUP_ADDRESS}\nTel: ${PICKUP_PHONE}`, [...payloads.map((payload, i) => ({ title: labels[i] || '🌐 Fiteny', payload })), { title: 'WhatsApp 034 46 756 87', payload: 'WHATSAPP_CONTACT' }]);
}
async function getProductPhotos(productId) {
  try {
    const rows = await query('SELECT id,image_url FROM product_photos WHERE product_id=? ORDER BY sort_order,id LIMIT 3', [productId]);
    const urls = rows.map(r => r.image_url).filter(url => /^https:\/\//i.test(url));
    const productRows = await query('SELECT image_url FROM products WHERE id=?', [productId]);
    const main = productRows[0]?.image_url;
    if (main && /^https:\/\//i.test(main) && !urls.includes(main) && urls.length < 3) urls.unshift(main);
    return [...new Set(urls)].slice(0, 3);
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
    await sendText(psid, `📸 Sarin'ny ${productName} (${photos.length}/3):`);
    // Send each original photo as a clean Messenger image attachment: no purchase buttons/cards.
    for (const url of photos.slice(0, 3)) await sendImage(psid, url);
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
  return sendText(psid, `${prefix}${name}${detail ? `\n${detail}` : ''}\nStock total: ${stock} • Efa ao anaty panier: ${alreadyInCart}\nMbola azo vidiana: ${remaining}\n\nSoraty eto ny isan'ny entana tianao (1 hatramin'ny ${remaining}).
Vidiny isanisany: ${price.toLocaleString('fr-FR')} Ar${unitPrice && unitPrice < Number(productRows[0]?.price_display || 0) ? ' (prix négocié)' : ''}.
🤝 Afaka manolotra vidiny ianao raha te hifampiraharaha, ohatra: 15 000.`);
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
async function showCartAfterOrder(psid) { return mainMenu(psid, 'Mbola miandry ny fanamarinana ny paiement ny commande-nao.'); }
async function startCheckout(psid) {
  const cart = await getCart(psid);
  if (!cart.length) return sendText(psid, 'Foana ny panier-nao. Misafidiana produit aloha.');
  const rows = await query('SELECT full_name,phone FROM customers WHERE psid=?', [psid]);
  const customer = rows[0] || {};
  const context = { checkout: true };
  if (!customer.full_name) {
    await saveConversation(psid, { state: 'checkout_name', context });
    return sendText(psid, 'Mba soraty ny anarana feno handraisana ny commande.');
  }
  if (!customer.phone) {
    await saveConversation(psid, { state: 'checkout_phone', context });
    return sendText(psid, 'Soraty ny numéro téléphone azo antsoina.');
  }
  return createOrderForPayment(psid, customer.full_name, customer.phone);
}
async function createOrderForPayment(psid, fullName, phone) {
  try {
    const order = await createPendingOrder(psid, 'delivery', '', 0);
    await saveConversation(psid, { state: 'payment_reference', context: { orderCode: order.code } });
    const lines = order.items.map(i => `• ${i.name} ×${i.quantity}: ${(Number(i.unit_price || i.price_display) * Number(i.quantity)).toLocaleString('fr-FR')} Ar`).join('\\n');
    await sendText(psid, `🧾 Récapitulatif commande ${order.code}\\n${lines}\\nSous-total: ${order.subtotal.toLocaleString('fr-FR')} Ar\\n\\n💳 Mandoa amin'ny MVola: ${PAYMENT_ACCOUNT.number} (${PAYMENT_ACCOUNT.name}). Rehefa vita dia soraty eto ny référence transaction.\\n⚠️ Tsy mbola voaray ho commande confirmée izany raha tsy voamarina ny paiement. Tsy mbola mila misafidy livraison/retrait na manome adresse ianao.`);
    return notifyAdmin(`🆕 COMMANDE MIANDRY PAIEMENT\\nCode: ${order.code}\\nClient: ${fullName} (${phone})\\nTotal produit: ${order.subtotal.toLocaleString('fr-FR')} Ar\\nMiandry paiement sy vérification.`);
  } catch (e) { return sendText(psid, e.message); }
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
  if (payload === 'WHATSAPP_CONTACT') return sendText(psid, 'Afaka mifandray aminay amin’ny WhatsApp ianao: https://wa.me/261344675687 (034 46 756 87).');
  if (payload === 'BOT_RESUME') { await saveConversation(psid, { handover: false, state: 'chat', context: {} }); return mainMenu(psid, 'Niverina ny Bot Assistance. Inona no ilainao?'); }
  if (payload === 'HUMAN_HANDOVER') {
    await saveConversation(psid, { handover: true, state: 'human', context: {}, startHandover: true });
    return sendButtonTemplate(psid, 'Eny ary, ampitaina amin’ny admin humain ny resakao. Hiato aloha ny valin’ny bot. Raha tsy misy activité admin mandritra ny 15 minitra dia hiverina ho azy izy.', [{ title: 'Hiverina amin’ny bot', payload: 'BOT_RESUME' }]);
  }
  if (payload === 'GET_STARTED' || payload === 'MAIN_MENU') return mainMenu(psid);
  if (payload === 'CATALOGUE') return showProducts(psid);
  if (payload === 'SEARCH_PRODUCT') { await saveConversation(psid, { state: 'search_product', context: {} }); return sendText(psid, 'Soraty ny anarana na teny mamaritra ilay produit tadiavinao. Raha misy lien produit dia azonao alefa koa.'); }
  if (payload === 'CART') return showCart(psid);
  if (payload === 'CLEAR_CART') { await clearCart(psid); await sendText(psid, 'Voafafa ny panier.'); return mainMenu(psid); }
  if (payload === 'CHECKOUT') return startCheckout(psid);
  if (payload === 'DELIVERY_FEES') return showDeliveryFees(psid, false);
  if (payload === 'DELIVERY') {
    const context = parseContext(convo);
    if (!context.orderCode || convo.state !== 'fulfillment_choice') return sendText(psid, 'Safidy livraison dia azo atao rehefa voamarina aloha ny paiement.');
    return showDeliveryFees(psid, true);
  }
  if (payload === 'PICKUP') {
    const context = parseContext(convo);
    if (!context.orderCode || convo.state !== 'fulfillment_choice') return sendText(psid, 'Safidy retrait dia azo atao rehefa voamarina aloha ny paiement.');
    await query("UPDATE orders SET delivery_type='pickup',delivery_address=?,delivery_fee=0,status='preparing' WHERE order_code=? AND status='paid'", [`Retrait: ${PICKUP_ADDRESS}`, context.orderCode]);
    const orders = await query('SELECT id,customer_name,phone,subtotal,total FROM orders WHERE order_code=?', [context.orderCode]);
    if (!orders.length) return sendText(psid, 'Tsy hita ilay commande na mbola tsy voamarina ny paiement.');
    const items = await query('SELECT oi.product_name,oi.quantity,oi.unit_price,oi.variant_attributes,p.image_url FROM order_items oi LEFT JOIN products p ON p.id=oi.product_id WHERE oi.order_id=?', [orders[0].id]);
    await saveConversation(psid, { state: 'chat', context: {} });
    await sendText(psid, `✅ Voamarina ny paiement ary voaray ny commande ${context.orderCode}.\\n📍 Retrait: ${PICKUP_ADDRESS}\\nTel: ${PICKUP_PHONE}\\nHifandray aminao izahay.`);
    const details = items.map(i => {
      const attrs = i.variant_attributes ? (typeof i.variant_attributes === 'string' ? JSON.parse(i.variant_attributes) : i.variant_attributes) : {};
      const variantText = Object.entries(attrs).map(([k, v]) => `${k}: ${v}`).join(' • ');
      return `• ${i.product_name} ×${i.quantity}${variantText ? ` (${variantText})` : ''} — ${(Number(i.unit_price)*i.quantity).toLocaleString('fr-FR')} Ar`;
    }).join('\\n');
    await notifyAdmin(`✅ COMMANDE CONFIRMÉE – RETRAIT\\nCode: ${context.orderCode}\\nClient: ${orders[0].customer_name}\\nTél: ${orders[0].phone}\\n${details}\\nTotal: ${Number(orders[0].subtotal).toLocaleString('fr-FR')} Ar\\nRetrait: ${PICKUP_ADDRESS}`, items[0]?.image_url || '');
    return mainMenu(psid, 'Voaray ny safidinao. Hifandray aminao ny admin.');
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
    const context = parseContext(convo);
    if (checkoutFlag !== '1' || convo.state !== 'fulfillment_choice' || !context.orderCode) {
      await sendText(psid, `Frais livraison ${rows[0].area}: ${Number(rows[0].fee).toLocaleString('fr-FR')} Ar.`);
      return mainMenu(psid);
    }
    await saveConversation(psid, { state: 'checkout_address', context: { ...context, area: rows[0].area, fee: Number(rows[0].fee) } });
    return sendText(psid, `Frais livraison ${rows[0].area}: ${Number(rows[0].fee).toLocaleString('fr-FR')} Ar. Soraty izao ny adresse exacte de livraison (trano/fokontany, quartier, commune ary repère).`);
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
  if (convo.state === 'checkout_name') {
    const fullName = message.trim();
    if (fullName.length < 2) return sendText(psid, 'Ampidiro azafady ny anarana feno.');
    await query('UPDATE customers SET full_name=? WHERE psid=?', [fullName, psid]);
    await saveConversation(psid, { state: 'checkout_phone', context: { ...context, fullName } });
    return sendText(psid, 'Soraty ny numéro téléphone azo antsoina (034..., 032..., 033... na 038...).');
  }
  if (convo.state === 'checkout_phone') {
    const phone = message.replace(/[\\s-]/g, '');
    if (!/^\\+?\\d{9,15}$/.test(phone)) return sendText(psid, 'Numéro téléphone tsy mety. Avereno azafady (oh: 0341234567).');
    await query('UPDATE customers SET phone=? WHERE psid=?', [phone, psid]);
    const rows = await query('SELECT full_name FROM customers WHERE psid=?', [psid]);
    return createOrderForPayment(psid, rows[0]?.full_name || context.fullName || '', phone);
  }
  if (convo.state === 'payment_reference') {
    if (message.length < 4) return sendText(psid, 'Ampidiro azafady ny référence transaction MVola.');
    const rows = await query('SELECT id,customer_name,phone,total FROM orders WHERE order_code=? AND psid=? AND status=?', [context.orderCode, psid, 'pending_payment']);
    if (!rows.length) return sendText(psid, 'Tsy misy commande miandry paiement mifanaraka amin’io. Mifandraisa amin’ny admin.');
    await query('UPDATE orders SET payment_note=? WHERE id=?', [message, rows[0].id]);
    await saveConversation(psid, { state: 'chat', context: {} });
    await sendText(psid, `📩 Voaray ny référence ${message}. Miandry vérification admin ny paiement. Tsy mbola confirmée ny commande. Hampandrenesina ianao rehefa voamarina.`);
    await notifyAdmin(`💳 PAIEMENT À VÉRIFIER\\nCommande: ${context.orderCode}\\nClient: ${rows[0].customer_name}\\nTél: ${rows[0].phone}\\nMontant: ${Number(rows[0].total).toLocaleString('fr-FR')} Ar\\nRéférence fournie: ${message}\\nHamarino ao amin'ny compte MVola alohan'ny hanindriana Confirmer.`);
    return;
  }
  if (convo.state === 'checkout_address') {
    const address = message.trim();
    if (address.length < 8) return sendText(psid, 'Mbola fohy loatra ny adresse. Ampidiro ny trano, fokontany/quartier, commune ary repère akaiky.');
    const fee = Number(context.fee || 0);
    const orders = await query('SELECT id,customer_name,phone,subtotal FROM orders WHERE order_code=? AND psid=? AND status=?', [context.orderCode, psid, 'paid']);
    if (!orders.length) return sendText(psid, 'Tsy mbola voamarina ny paiement. Tsy azo faritana ny livraison.');
    await query("UPDATE orders SET delivery_type='delivery',delivery_address=?,delivery_fee=?,total=subtotal+?,status='preparing' WHERE id=?", [`${context.area}: ${address}`, fee, fee, orders[0].id]);
    const items = await query('SELECT oi.product_name,oi.quantity,oi.unit_price,oi.variant_attributes,p.image_url FROM order_items oi LEFT JOIN products p ON p.id=oi.product_id WHERE oi.order_id=?', [orders[0].id]);
    const total = Number(orders[0].subtotal) + fee;
    await saveConversation(psid, { state: 'chat', context: {} });
    await sendText(psid, `✅ Voamarina ny paiement ary voaray ny commande ${context.orderCode}.\\nLivraison: ${context.area}\\nFrais livraison: ${fee.toLocaleString('fr-FR')} Ar\\nTotal: ${total.toLocaleString('fr-FR')} Ar. Hifandray aminao izahay.`);
    const details = items.map(i => {
      const attrs = i.variant_attributes ? (typeof i.variant_attributes === 'string' ? JSON.parse(i.variant_attributes) : i.variant_attributes) : {};
      const variantText = Object.entries(attrs).map(([k, v]) => `${k}: ${v}`).join(' • ');
      return `• ${i.product_name} ×${i.quantity}${variantText ? ` (${variantText})` : ''} — ${(Number(i.unit_price)*i.quantity).toLocaleString('fr-FR')} Ar`;
    }).join('\\n');
    await notifyAdmin(`✅ COMMANDE CONFIRMÉE – LIVRAISON\\nCode: ${context.orderCode}\\nClient: ${orders[0].customer_name}\\nTél: ${orders[0].phone}\\n${details}\\nAdresse: ${context.area}: ${address}\\nFrais livraison: ${fee.toLocaleString('fr-FR')} Ar\\nTotal: ${total.toLocaleString('fr-FR')} Ar`, items[0]?.image_url || '');
    return mainMenu(psid, 'Voaray ny commande. Misaotra!');
  }
  if (convo.state === 'search_product') {
    await saveConversation(psid, { state: 'chat', context: {} });
    const found = await listProducts(message);
    if (found.length) return showProducts(psid, message);
    const catalogue = await listProducts();
    try {
      const help = await answerWithGemini({ message: `Tsy nahita vokatra mifanaraka amin'ny teny hoe “${message}” izahay. Ampio ilay client hanazava izay tadiaviny, ary aza mamorona vokatra na vidiny.`, products: catalogue });
      await sendText(psid, help);
      return mainMenu(psid, 'Afaka misafidy amin’ny menu ianao, na manoratra izay tadiavinao amin’ny teny tsotra.');
    } catch { return mainMenu(psid, 'Tsy nahita ilay produit aho. Azonao faritana amin’ny teny hafa ve?'); }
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
  const incomingText = String(event.message?.text || '').trim().toLowerCase();
  const currentConversation = await getConversation(psid);
  if (Number(currentConversation.handover) === 1 && incomingPayload !== 'BOT_RESUME' && !['bot','reprendre',"hiverina amin'ny bot"].includes(incomingText)) return;
  if (!customer?.preferred_language && !String(incomingPayload).startsWith('LANG_')) return sendLanguageChoice(psid);
  if (event.postback?.payload) return handlePayload(psid, String(event.postback.payload));
  const quickPayload = event.message?.quick_reply?.payload;
  if (quickPayload) return handlePayload(psid, String(quickPayload), event.message?.text || '');
  if (event.message?.attachments?.length) {
    const attachment = event.message.attachments[0];
    if (attachment.type === 'image' && attachment.payload?.url && currentConversation.state === 'payment_reference') {
      const paymentContext = parseContext(currentConversation);
      const rows = await query('SELECT id,customer_name,phone,total FROM orders WHERE order_code=? AND psid=? AND status=?', [paymentContext.orderCode, psid, 'pending_payment']);
      if (!rows.length) return sendText(psid, 'Tsy nahita commande miandry paiement. Mifandraisa amin’ny admin.');
      await query('UPDATE orders SET payment_note=? WHERE id=?', [`Preuve image: ${attachment.payload.url}`, rows[0].id]);
      await saveConversation(psid, { state: 'chat', context: {} });
      await sendText(psid, '📩 Voaray ny preuve de paiement. Miandry vérification admin ny commande. Hampandrenesina ianao rehefa voamarina.');
      return notifyAdmin(`💳 PREUVE DE PAIEMENT À VÉRIFIER\\nCommande: ${paymentContext.orderCode}\\nClient: ${rows[0].customer_name}\\nTél: ${rows[0].phone}\\nMontant: ${Number(rows[0].total).toLocaleString('fr-FR')} Ar\\nHamarino ao amin'ny compte MVola alohan'ny hanindriana Confirmer.`, attachment.payload.url);
    }
    if (attachment.type === 'image' && attachment.payload?.url) {
      try {
        const products = await listProducts();
        const raw = await analyzeImageWithFallback(attachment.payload.url, products, event.message.text || '');
        const cleaned = String(raw).replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
        const match = cleaned.match(/\{[\s\S]*\}/);
        const data = match ? JSON.parse(match[0]) : {};
        const product = products.find(p => Number(p.id) === Number(data.product_id));
        if (product) {
          await sendText(psid, `Mety ho ${product.name} ilay entana hita amin’ny sary. Ity ny produit ao amin’ny catalogue:`);
          return showProducts(psid, product.name);
        }
        await sendText(psid, 'Voaray ny sary, saingy tsy nahita produit tena azo antoka mifanaraka aminy aho. Ireto ny entana misy stock azonao jerena:');
        return showProducts(psid);
      } catch (error) {
        console.warn('[BOT FLOW] Image matching failed:', error.message);
        await sendText(psid, 'Voaray ny sarinao fa tsy afaka namantatra azy aho amin’izao. Azonao soratana ny anaran’ilay produit na ny antsipiriany tadiavinao.');
        return mainMenu(psid);
      }
    }
    if (attachment.type === 'fallback') return sendText(psid, 'Voaray ny lien na attachment. Raha lien produit no alefanao dia hiezaka hitady azy ao amin’ny catalogue aho; azonao ampiana anaran’ilay entana koa.');
  }
  if (event.message?.text) return handleText(psid, event.message.text);
  return mainMenu(psid);
}
async function notifyCustomerPaymentVerified(orderCode) {
  const rows = await query('SELECT psid FROM orders WHERE order_code=? AND status=?', [orderCode, 'paid']);
  if (!rows.length) return;
  const psid = rows[0].psid;
  await saveConversation(psid, { state: 'fulfillment_choice', context: { orderCode } });
  await sendQuickReplies(psid, `✅ Voamarina ny paiement amin'ny commande ${orderCode}. Safidio izao ny fomba handraisana azy:`, [
    { title: '🚚 Livraison', payload: 'DELIVERY' },
    { title: '📍 Retrait', payload: 'PICKUP' }
  ]);
}
module.exports = { handleMessengerEvent, mainMenu, getConversation, saveConversation, notifyCustomerPaymentVerified, HANDOVER_TIMEOUT_MS };
