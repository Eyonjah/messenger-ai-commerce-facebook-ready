const { query, pool } = require('./db');

function normalizeAttributes(attributes) {
  const out = {};
  for (const key of Object.keys(attributes || {}).sort((a, b) => a.localeCompare(b))) {
    const value = String(attributes[key] ?? '').trim();
    if (value) out[String(key).trim()] = value;
  }
  return out;
}
function variantKey(attributes) { return JSON.stringify(normalizeAttributes(attributes)); }

async function listProducts(search = '') {
  const rawSearch = String(search || '').trim();
  const baseWhere = 'p.is_active=1 AND p.deleted_at IS NULL';
  const params = [];
  let where = baseWhere;
  let orderBy = 'p.id DESC';
  if (rawSearch) {
    if (/^https?:\/\//i.test(rawSearch)) {
      let url = rawSearch.replace(/[),.!?]+$/, '');
      let postId = '';
      try {
        const parsed = new URL(url);
        const m = (parsed.pathname + parsed.search).match(/(?:posts|videos|photos|permalink|story_fbid|fbid)[\/=.-]+(\d{5,})/i);
        postId = m?.[1] || '';
      } catch {}
      where += " AND (p.product_url LIKE ? OR (? <> '' AND p.facebook_post_id=?))";
      params.push('%' + url + '%', postId, postId);
    } else {
      const stop = new Set(['mitady','mila','tadiaviko','tadiavina','azafady','mba','omeo','asehoy','show','find','search','the','and','for','with','please','any','want','looking','item','produit','entana','https','http','www','ilay','ireo','misy','ve','sao','mba']);
      const aliases = {
        kiraro:['kiraro','chaussure','chaussures','shoe','shoes','sandal','sandale'],
        akanjo:['akanjo','vetement','vêtement','robe','shirt','dress','tshirt','t-shirt'],
        kitapo:['kitapo','sac','bag','handbag'],
        mainty:['mainty','noir','black'], fotsy:['fotsy','blanc','white'],
        mena:['mena','rouge','red'], manga:['manga','bleu','blue'],
        vehivavy:['vehivavy','femme','women','woman'], lehilahy:['lehilahy','homme','men','man']
      };
      const tokens = [...new Set((rawSearch.toLocaleLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').match(/[\p{L}\p{N}]{2,}/gu) || []).filter(t => !stop.has(t)))].slice(0,10);
      if (!tokens.length) return [];
      const expanded = new Set(tokens);
      for (const token of tokens) for (const [key, values] of Object.entries(aliases)) if (token === key || values.includes(token)) values.forEach(v => expanded.add(v));
      const terms = [...expanded].slice(0,24);
      const clauses = terms.map(() => '(p.name LIKE ? OR p.description LIKE ? OR p.product_url LIKE ? OR EXISTS (SELECT 1 FROM product_variants sv WHERE sv.product_id=p.id AND sv.is_active=1 AND sv.attributes_json LIKE ?))');
      where += ' AND (' + clauses.join(' OR ') + ')';
      for (const term of terms) params.push('%'+term+'%', '%'+term+'%', '%'+term+'%', '%'+term+'%');
      const scores = terms.map(() => '(CASE WHEN p.name LIKE ? THEN 5 WHEN p.description LIKE ? THEN 3 WHEN p.product_url LIKE ? THEN 1 WHEN EXISTS (SELECT 1 FROM product_variants sx WHERE sx.product_id=p.id AND sx.is_active=1 AND sx.attributes_json LIKE ?) THEN 2 ELSE 0 END)');
      orderBy = '(' + scores.join(' + ') + ') DESC, p.id DESC';
      for (const term of terms) params.push('%'+term+'%', '%'+term+'%', '%'+term+'%', '%'+term+'%');
    }
  }
  return query(`SELECT p.id,p.name,p.description,p.image_url,p.product_url,p.facebook_post_id,p.price_display,p.stock,
    CASE WHEN EXISTS(SELECT 1 FROM product_variants v WHERE v.product_id=p.id)
      THEN (SELECT COALESCE(SUM(v2.stock),0) FROM product_variants v2 WHERE v2.product_id=p.id AND v2.is_active=1)
      ELSE p.stock END AS available_stock
    FROM products p WHERE ${where}
    AND ((EXISTS(SELECT 1 FROM product_variants v WHERE v.product_id=p.id) AND EXISTS(SELECT 1 FROM product_variants v2 WHERE v2.product_id=p.id AND v2.is_active=1 AND v2.stock>0))
      OR (NOT EXISTS(SELECT 1 FROM product_variants v WHERE v.product_id=p.id) AND p.stock>0))
    ORDER BY ${orderBy} LIMIT 10`, params);
}
async function listCatalogueForMatching(limit = 120) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 120, 200));
  return query(`SELECT p.id,p.name,p.description,p.image_url,p.product_url,p.facebook_post_id,p.price_display,p.stock,
    CASE WHEN EXISTS(SELECT 1 FROM product_variants v WHERE v.product_id=p.id)
      THEN (SELECT COALESCE(SUM(v2.stock),0) FROM product_variants v2 WHERE v2.product_id=p.id AND v2.is_active=1)
      ELSE p.stock END AS available_stock
    FROM products p WHERE p.is_active=1 AND p.deleted_at IS NULL
    AND ((EXISTS(SELECT 1 FROM product_variants v WHERE v.product_id=p.id) AND EXISTS(SELECT 1 FROM product_variants v2 WHERE v2.product_id=p.id AND v2.is_active=1 AND v2.stock>0))
      OR (NOT EXISTS(SELECT 1 FROM product_variants v WHERE v.product_id=p.id) AND p.stock>0))
    ORDER BY p.updated_at DESC,p.id DESC LIMIT ${safeLimit}`);
}
async function getProductVariants(productId) {
  const rows = await query('SELECT id,product_id,attributes_json,stock,is_active FROM product_variants WHERE product_id=? AND is_active=1 AND stock>0 ORDER BY id', [productId]);
  return rows.map(row => ({ ...row, attributes: typeof row.attributes_json === 'string' ? JSON.parse(row.attributes_json) : row.attributes_json }));
}
async function getVariantSelection(productId, chosen = {}) {
  const configured = await query('SELECT id FROM product_variants WHERE product_id=? LIMIT 1', [productId]);
  const variants = await getProductVariants(productId);
  if (!configured.length) return { hasVariants: false, variants: [], nextKey: null, options: [], complete: false };
  if (!variants.length) return { hasVariants: true, variants: [], nextKey: null, options: [], complete: false, soldOut: true };
  const allKeys = [...new Set(variants.flatMap(v => Object.keys(v.attributes || {})))];
  const priority = ['Couleur', 'Color', 'Colour', 'Taille', 'Size', 'Pointure', 'Shoe size'];
  const keys = allKeys.sort((a, b) => { const ai = priority.findIndex(x => x.toLowerCase() === a.toLowerCase()); const bi = priority.findIndex(x => x.toLowerCase() === b.toLowerCase()); return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi) || a.localeCompare(b); });
  for (const key of keys) {
    if (chosen[key]) continue;
    const options = [...new Set(variants.filter(v => Object.entries(chosen).every(([k, val]) => v.attributes[k] === val)).map(v => v.attributes[key]).filter(Boolean))];
    return { hasVariants: true, variants, nextKey: key, options, complete: false };
  }
  const match = variants.find(v => Object.entries(chosen).every(([k, val]) => v.attributes[k] === val));
  return { hasVariants: true, variants, nextKey: null, options: [], complete: true, variant: match || null };
}
async function saveProductVariants(productId, variants) {
  if (!Array.isArray(variants)) throw new Error('Ny variantes dia tokony ho liste.');
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [products] = await conn.execute('SELECT id FROM products WHERE id=? FOR UPDATE', [productId]);
    if (!products.length) throw new Error('Produit tsy hita.');
    await conn.execute('UPDATE product_variants SET stock=0,is_active=0 WHERE product_id=?', [productId]);
    for (const item of variants) {
      const attributes = normalizeAttributes(item.attributes || {});
      const stock = Number(item.stock);
      if (!Object.keys(attributes).length) throw new Error('Chaque variante doit avoir au moins une option (ex: Couleur).');
      if (!Number.isInteger(stock) || stock < 0) throw new Error('Stock variante tsy mety.');
      const key = variantKey(attributes);
      await conn.execute(`INSERT INTO product_variants (product_id,variant_key,attributes_json,stock,is_active)
        VALUES (?,?,?,?,1) ON DUPLICATE KEY UPDATE attributes_json=VALUES(attributes_json),stock=VALUES(stock),is_active=1`,
        [productId, key, JSON.stringify(attributes), stock]);
    }
    const [totals] = await conn.execute('SELECT COALESCE(SUM(stock),0) AS total FROM product_variants WHERE product_id=? AND is_active=1', [productId]);
    await conn.execute('UPDATE products SET stock=?,is_active=IF(? > 0,1,is_active) WHERE id=?', [Number(totals[0].total), Number(totals[0].total), productId]);
    await conn.commit();
    return getProductVariants(productId);
  } catch (error) { await conn.rollback(); throw error; }
  finally { conn.release(); }
}
async function addToCart(psid, productId, quantity, variantId = 0, unitPrice = null) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) throw new Error('Isa tsy mety.');
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [products] = await conn.execute('SELECT id,name,stock,is_active,price_display,price_minimum FROM products WHERE id=? FOR UPDATE', [productId]);
    if (!products.length || !products[0].is_active) throw new Error('Produit tsy hita na tsy actif.');
    let available = Number(products[0].stock), variantAttrs = null;
    if (Number(variantId) > 0) {
      const [vars] = await conn.execute('SELECT id,attributes_json,stock,is_active FROM product_variants WHERE id=? AND product_id=? FOR UPDATE', [variantId, productId]);
      if (!vars.length || !vars[0].is_active) throw new Error('Variante tsy hita intsony.');
      available = Number(vars[0].stock);
      variantAttrs = vars[0].attributes_json;
    } else {
      const [vars] = await conn.execute('SELECT id FROM product_variants WHERE product_id=? LIMIT 1', [productId]);
      if (vars.length) throw new Error('Misafidiana couleur/taille/pointure aloha.');
    }
    const [existing] = await conn.execute('SELECT id,quantity FROM carts WHERE psid=? AND product_id=? AND COALESCE(variant_id,0)=? ORDER BY id DESC LIMIT 1 FOR UPDATE', [psid, productId, Number(variantId) || 0]);
    const combined = (existing[0]?.quantity || 0) + quantity;
    if (available < combined) {
      const remaining = Math.max(0, available - Number(existing[0]?.quantity || 0));
      throw new Error(`Stock total ${available}; efa ao anaty panier ${Number(existing[0]?.quantity || 0)}. Mbola azo ampiana ${remaining} ihany amin'ity variante ity.`);
    }
    const agreedPrice = unitPrice == null ? Number(products[0].price_display) : Number(unitPrice);
    const minimum = Number(products[0].price_minimum || 0) > 0 ? Math.min(Number(products[0].price_display), Number(products[0].price_minimum)) : Number(products[0].price_display);
    if (!Number.isFinite(agreedPrice) || agreedPrice < minimum || agreedPrice > Number(products[0].price_display)) throw new Error('Tsy mifanaraka amin’ny vidiny azo ekena ny prix.');
    if (existing.length) await conn.execute('UPDATE carts SET quantity=?,unit_price=? WHERE id=?', [combined, agreedPrice, existing[0].id]);
    else await conn.execute('INSERT INTO carts (psid,product_id,variant_id,quantity,unit_price) VALUES (?,?,?,?,?)', [psid, productId, Number(variantId) || 0, quantity, agreedPrice]);
    await conn.commit();
    return { name: products[0].name, attributes: variantAttrs ? JSON.parse(variantAttrs) : {}, quantity: combined, unit_price: agreedPrice };
  } catch (error) { await conn.rollback(); throw error; }
  finally { conn.release(); }
}
async function clearCart(psid) { await query('DELETE FROM carts WHERE psid=?', [psid]); return { ok: true }; }
async function getCart(psid) {
  // COALESCE keeps older cart rows with a NULL variant_id visible as the default variant (0).
  const rows = await query(`SELECT c.product_id,COALESCE(c.variant_id,0) AS variant_id,c.quantity,c.unit_price,p.name,p.price_display,
    CASE WHEN COALESCE(c.variant_id,0)>0 THEN v.stock ELSE p.stock END AS stock,
    CASE WHEN COALESCE(c.variant_id,0)>0 THEN v.attributes_json ELSE NULL END AS attributes_json
    FROM carts c JOIN products p ON p.id=c.product_id
    LEFT JOIN product_variants v ON v.id=COALESCE(c.variant_id,0) AND v.product_id=c.product_id
    WHERE c.psid=? ORDER BY c.id`, [psid]);
  return rows.map(r => ({ ...r, attributes: r.attributes_json ? (typeof r.attributes_json === 'string' ? JSON.parse(r.attributes_json) : r.attributes_json) : {} }));
}
async function createPendingOrder(psid, deliveryType, address = '', deliveryFee = 0) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [items] = await conn.execute(`SELECT c.product_id,c.variant_id,c.quantity,c.unit_price,p.name,p.price_display,p.stock,
      v.stock AS variant_stock,v.attributes_json
      FROM carts c JOIN products p ON p.id=c.product_id
      LEFT JOIN product_variants v ON v.id=c.variant_id WHERE c.psid=? FOR UPDATE`, [psid]);
    if (!items.length) throw new Error('Foana ny panier.');
    for (const item of items) {
      if (Number(item.variant_id) === 0) {
        const [hasVariants] = await conn.execute('SELECT id FROM product_variants WHERE product_id=? AND is_active=1 AND stock>0 LIMIT 1', [item.product_id]);
        if (hasVariants.length) throw new Error(`Misy ${item.name} ao anaty panier talohan'ny fametrahana variantes. Foano ny panier dia ampio indray ilay produit ary fidio ny safidy.`);
      }
      const stock = Number(item.variant_id) > 0 ? Number(item.variant_stock || 0) : Number(item.stock);
      if (stock < item.quantity) throw new Error(`Tsy ampy stock: ${item.name}`);
    }
    const subtotal = items.reduce((s, x) => s + Number(x.unit_price || x.price_display) * x.quantity, 0);
    const fee = deliveryType === 'pickup' ? 0 : Number(deliveryFee || 0);
    if (!Number.isFinite(fee) || fee < 0) throw new Error('Frais livraison tsy mety.');
    const total = subtotal + fee;
    const code = `CMD-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random()*90+10)}`;
    const [customerRows] = await conn.execute('SELECT full_name,phone FROM customers WHERE psid=? FOR UPDATE', [psid]);
    const customerName = customerRows[0]?.full_name || null;
    const customerPhone = customerRows[0]?.phone || null;
    if (!customerName || !customerPhone) throw new Error('Fenoy aloha ny anarana sy numéro téléphone an’ny client.');
    const [order] = await conn.execute(`INSERT INTO orders (order_code,psid,customer_name,phone,delivery_type,delivery_address,delivery_fee,subtotal,total)
      VALUES (?,?,?,?,?,?,?,?,?)`, [code, psid, customerName, customerPhone, deliveryType, address, fee, subtotal, total]);
    for (const item of items) {
      const attrs = item.attributes_json ? (typeof item.attributes_json === 'string' ? item.attributes_json : JSON.stringify(item.attributes_json)) : null;
      await conn.execute(`INSERT INTO order_items (order_id,product_id,product_name,unit_price,quantity,variant_id,variant_attributes)
        VALUES (?,?,?,?,?,?,?)`, [order.insertId, item.product_id, item.name, item.unit_price || item.price_display, item.quantity, item.variant_id || 0, attrs]);
    }
    await conn.execute('DELETE FROM carts WHERE psid=?', [psid]);
    await conn.commit();
    return { code, subtotal, fee, total, items };
  } catch (error) { await conn.rollback(); throw error; }
  finally { conn.release(); }
}
async function markOrderPaid(orderCode) {
  const conn = await pool.getConnection();
  const zeroStockPosts = [];
  try {
    await conn.beginTransaction();
    const [orders] = await conn.execute('SELECT * FROM orders WHERE order_code=? FOR UPDATE', [orderCode]);
    if (!orders.length) throw new Error('Commande tsy hita.');
    const order = orders[0];
    if (order.stock_deducted) { await conn.commit(); return { alreadyProcessed: true, zeroStockPosts: [] }; }
    if (order.status !== 'pending_payment') throw new Error(`Tsy azo hamarinina ity commande ity satria ${order.status}.`);
    const [items] = await conn.execute('SELECT * FROM order_items WHERE order_id=?', [order.id]);
    for (const item of items) {
      if (Number(item.variant_id) > 0) {
        const [variants] = await conn.execute('SELECT id,stock,product_id FROM product_variants WHERE id=? FOR UPDATE', [item.variant_id]);
        if (!variants.length || Number(variants[0].stock) < item.quantity) throw new Error(`Stock variante tsy ampy: ${item.product_name}`);
        await conn.execute('UPDATE product_variants SET stock=stock-? WHERE id=?', [item.quantity, item.variant_id]);
        const [sumRows] = await conn.execute('SELECT COALESCE(SUM(stock),0) AS total FROM product_variants WHERE product_id=? AND is_active=1', [item.product_id]);
        const newTotal = Number(sumRows[0].total);
        const [productRows] = await conn.execute('SELECT facebook_post_id,name FROM products WHERE id=? FOR UPDATE', [item.product_id]);
        await conn.execute('UPDATE products SET stock=?,is_active=? WHERE id=?', [newTotal, newTotal > 0 ? 1 : 0, item.product_id]);
        if (newTotal === 0 && productRows[0]?.facebook_post_id) zeroStockPosts.push({ postId: productRows[0].facebook_post_id, name: productRows[0].name });
      } else {
        const [configuredVariants] = await conn.execute('SELECT id FROM product_variants WHERE product_id=? LIMIT 1', [item.product_id]);
        if (configuredVariants.length) throw new Error(`Commande ${orderCode} noforonina talohan'ny variantes ho an'ny ${item.product_name}. Vitao na foano aloha ireo anciennes commandes alohan'ny hanamarinana paiement.`);
        const [products] = await conn.execute('SELECT stock,facebook_post_id,name FROM products WHERE id=? FOR UPDATE', [item.product_id]);
        if (!products.length || products[0].stock < item.quantity) throw new Error(`Stock tsy ampy: ${item.product_name}`);
        const newStock = Number(products[0].stock) - item.quantity;
        await conn.execute('UPDATE products SET stock=?,is_active=? WHERE id=?', [newStock, newStock > 0 ? 1 : 0, item.product_id]);
        if (newStock === 0 && products[0].facebook_post_id) zeroStockPosts.push({ postId: products[0].facebook_post_id, name: products[0].name });
      }
    }
    await conn.execute("UPDATE orders SET status='paid',stock_deducted=1 WHERE id=?", [order.id]);
    await conn.commit();
    return { alreadyProcessed: false, zeroStockPosts };
  } catch (error) { await conn.rollback(); throw error; }
  finally { conn.release(); }
}
module.exports = { listProducts, listCatalogueForMatching, getProductVariants, getVariantSelection, saveProductVariants, addToCart, getCart, clearCart, createPendingOrder, markOrderPaid };
