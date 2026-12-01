const { query, pool } = require("./db");

async function listProducts(search = "") {
  if (search) {
    return query(
      "SELECT id,name,description,image_url,product_url,price_display,stock FROM products WHERE is_active=1 AND stock>0 AND name LIKE ? ORDER BY id DESC LIMIT 10",
      [`%${search}%`]
    );
  }
  return query("SELECT id,name,description,image_url,product_url,price_display,stock FROM products WHERE is_active=1 AND stock>0 ORDER BY id DESC LIMIT 10");
}

async function addToCart(psid, productId, quantity) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) throw new Error("Isa tsy mety.");
  const rows = await query("SELECT id,name,stock FROM products WHERE id=? AND is_active=1", [productId]);
  if (!rows.length || rows[0].stock < quantity) throw new Error("Tsy ampy stock na tsy hita ilay produit.");
  await query(
    `INSERT INTO carts (psid,product_id,quantity) VALUES (?,?,?)
     ON DUPLICATE KEY UPDATE quantity=quantity+VALUES(quantity)`,
    [psid, productId, quantity]
  );
  return rows[0].name;
}

async function getCart(psid) {
  return query(
    `SELECT c.product_id,c.quantity,p.name,p.price_display,p.stock
     FROM carts c JOIN products p ON p.id=c.product_id WHERE c.psid=?`,
    [psid]
  );
}

async function createPendingOrder(psid, deliveryType, address = "", deliveryFee = 0) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [items] = await conn.execute(
      `SELECT c.product_id,c.quantity,p.name,p.price_display,p.stock
       FROM carts c JOIN products p ON p.id=c.product_id WHERE c.psid=? FOR UPDATE`, [psid]
    );
    if (!items.length) throw new Error("Foana ny panier.");
    for (const item of items) {
      if (item.stock < item.quantity) throw new Error(`Tsy ampy stock: ${item.name}`);
    }
    const subtotal = items.reduce((s, x) => s + Number(x.price_display) * x.quantity, 0);
    const fee = deliveryType === "pickup" ? 0 : Number(deliveryFee || 0);
    const total = subtotal + fee;
    const code = `CMD-${Date.now().toString(36).toUpperCase()}`;
    const [order] = await conn.execute(
      `INSERT INTO orders (order_code,psid,delivery_type,delivery_address,delivery_fee,subtotal,total)
       VALUES (?,?,?,?,?,?,?)`,
      [code, psid, deliveryType, address, fee, subtotal, total]
    );
    for (const item of items) {
      await conn.execute(
        "INSERT INTO order_items (order_id,product_id,product_name,unit_price,quantity) VALUES (?,?,?,?,?)",
        [order.insertId, item.product_id, item.name, item.price_display, item.quantity]
      );
    }
    await conn.execute("DELETE FROM carts WHERE psid=?", [psid]);
    await conn.commit();
    return { code, subtotal, fee, total, items };
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

async function markOrderPaid(orderCode) {
  const conn = await pool.getConnection();
  let zeroStockPosts = [];
  try {
    await conn.beginTransaction();
    const [orders] = await conn.execute("SELECT * FROM orders WHERE order_code=? FOR UPDATE", [orderCode]);
    if (!orders.length) throw new Error("Commande tsy hita.");
    const order = orders[0];
    if (order.stock_deducted) {
      await conn.commit();
      return { alreadyProcessed: true, zeroStockPosts: [] };
    }
    const [items] = await conn.execute("SELECT * FROM order_items WHERE order_id=?", [order.id]);
    for (const item of items) {
      const [products] = await conn.execute("SELECT stock,facebook_post_id,name FROM products WHERE id=? FOR UPDATE", [item.product_id]);
      if (!products.length || products[0].stock < item.quantity) throw new Error(`Stock tsy ampy: ${item.product_name}`);
      const newStock = products[0].stock - item.quantity;
      await conn.execute("UPDATE products SET stock=?, is_active=? WHERE id=?", [newStock, newStock > 0 ? 1 : 0, item.product_id]);
      if (newStock === 0 && products[0].facebook_post_id) {
        zeroStockPosts.push({ postId: products[0].facebook_post_id, name: products[0].name });
      }
    }
    await conn.execute("UPDATE orders SET status='paid',stock_deducted=1 WHERE id=?", [order.id]);
    await conn.commit();
    return { alreadyProcessed: false, zeroStockPosts };
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

module.exports = { listProducts, addToCart, getCart, createPendingOrder, markOrderPaid };
