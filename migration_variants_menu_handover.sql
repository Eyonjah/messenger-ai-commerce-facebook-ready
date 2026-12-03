-- Messenger AI Commerce Bot: variants, cart/order snapshots and admin handover.
-- BACKUP FIRST. Run this ONCE on the existing commerce_bot database.
USE commerce_bot;

CREATE TABLE IF NOT EXISTS product_variants (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  product_id BIGINT UNSIGNED NOT NULL,
  variant_key VARCHAR(700) NOT NULL,
  attributes_json JSON NOT NULL,
  stock INT NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_product_variant (product_id, variant_key),
  INDEX idx_variant_stock (product_id, is_active, stock),
  CONSTRAINT fk_variant_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

ALTER TABLE carts DROP INDEX uniq_cart_item;
ALTER TABLE carts ADD COLUMN variant_id BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER product_id;
ALTER TABLE carts ADD UNIQUE KEY uniq_cart_variant (psid, product_id, variant_id);

ALTER TABLE order_items ADD COLUMN variant_id BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER product_id;
ALTER TABLE order_items ADD COLUMN variant_attributes JSON NULL AFTER variant_id;

ALTER TABLE conversations ADD COLUMN context_json JSON NULL AFTER state;
ALTER TABLE conversations ADD COLUMN handover_started_at DATETIME NULL AFTER context_json;
ALTER TABLE conversations ADD COLUMN admin_last_activity_at DATETIME NULL AFTER handover_started_at;

-- Legacy carts and orders keep variant_id=0 and continue using products.stock.
-- Existing product stock is NOT moved or deleted. New variant stock is managed separately.
