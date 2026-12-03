CREATE DATABASE IF NOT EXISTS commerce_bot CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE commerce_bot;

CREATE TABLE IF NOT EXISTS products (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(180) NOT NULL,
  description TEXT,
  image_url TEXT,
  product_url TEXT,
  facebook_post_id VARCHAR(100),
  price_display DECIMAL(12,2) NOT NULL DEFAULT 0,
  price_minimum DECIMAL(12,2) NOT NULL DEFAULT 0,
  stock INT NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_product_name (name),
  INDEX idx_product_active_stock (is_active, stock)
);

CREATE TABLE IF NOT EXISTS customers (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  psid VARCHAR(100) NOT NULL UNIQUE,
  display_name VARCHAR(180),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS carts (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  psid VARCHAR(100) NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  quantity INT NOT NULL DEFAULT 1,
  unit_price DECIMAL(12,2) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_cart_item (psid, product_id),
  CONSTRAINT fk_cart_product FOREIGN KEY (product_id) REFERENCES products(id)
);

CREATE TABLE IF NOT EXISTS orders (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_code VARCHAR(40) NOT NULL UNIQUE,
  psid VARCHAR(100) NOT NULL,
  customer_name VARCHAR(180),
  phone VARCHAR(40),
  delivery_type ENUM('delivery','pickup') DEFAULT 'delivery',
  delivery_address TEXT,
  delivery_fee DECIMAL(12,2) NOT NULL DEFAULT 0,
  subtotal DECIMAL(12,2) NOT NULL DEFAULT 0,
  total DECIMAL(12,2) NOT NULL DEFAULT 0,
  status ENUM('pending_payment','paid','preparing','shipped','completed','cancelled') NOT NULL DEFAULT 'pending_payment',
  payment_note TEXT,
  stock_deducted TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_orders_psid (psid),
  INDEX idx_orders_status (status)
);

CREATE TABLE IF NOT EXISTS order_items (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  product_name VARCHAR(180) NOT NULL,
  unit_price DECIMAL(12,2) NOT NULL,
  quantity INT NOT NULL,
  CONSTRAINT fk_item_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  CONSTRAINT fk_item_product FOREIGN KEY (product_id) REFERENCES products(id)
);

CREATE TABLE IF NOT EXISTS conversations (
  psid VARCHAR(100) PRIMARY KEY,
  handover TINYINT(1) NOT NULL DEFAULT 0,
  state VARCHAR(40) NOT NULL DEFAULT 'chat',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS delivery_rates (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  area VARCHAR(120) NOT NULL UNIQUE,
  fee DECIMAL(12,2) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1
);


-- Incoming payment SMS: saved for review; never auto-confirms a payment by amount alone.
CREATE TABLE IF NOT EXISTS payment_sms (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  sender VARCHAR(180),
  message_text TEXT NOT NULL,
  sent_stamp BIGINT NULL,
  received_stamp BIGINT NULL,
  sim_slot VARCHAR(40),
  fingerprint CHAR(64) NOT NULL UNIQUE,
  review_status ENUM('new','reviewed','linked') NOT NULL DEFAULT 'new',
  linked_order_code VARCHAR(40) NULL,
  received_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_payment_sms_status (review_status, received_at)
);


CREATE TABLE IF NOT EXISTS facebook_groups (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(180) NOT NULL,
  group_url TEXT NOT NULL,
  category VARCHAR(100) DEFAULT 'Général',
  notes TEXT,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ad_campaigns (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  product_id BIGINT UNSIGNED NOT NULL,
  title VARCHAR(220) NOT NULL,
  copy_text TEXT NOT NULL,
  hashtags VARCHAR(500),
  target_mode ENUM('all','selected') NOT NULL DEFAULT 'all',
  status ENUM('draft','ready','published_manually','published_page') NOT NULL DEFAULT 'draft',
  page_post_id VARCHAR(120) NULL,
  page_published_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_campaign_product FOREIGN KEY (product_id) REFERENCES products(id)
);

CREATE TABLE IF NOT EXISTS ad_campaign_groups (
  campaign_id BIGINT UNSIGNED NOT NULL,
  group_id BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (campaign_id, group_id),
  CONSTRAINT fk_acg_campaign FOREIGN KEY (campaign_id) REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  CONSTRAINT fk_acg_group FOREIGN KEY (group_id) REFERENCES facebook_groups(id) ON DELETE CASCADE
);


CREATE TABLE IF NOT EXISTS product_photos (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  product_id BIGINT UNSIGNED NOT NULL,
  image_url TEXT NOT NULL,
  public_id VARCHAR(255) NULL,
  sort_order TINYINT UNSIGNED NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_product_photos (product_id,sort_order),
  CONSTRAINT fk_product_photos_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);


-- Idempotency and audit log for automatic replies to Page comments.
CREATE TABLE IF NOT EXISTS page_comment_auto_replies (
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
);
