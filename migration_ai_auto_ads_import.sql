-- AI commerce upgrades: daily Facebook Page ads and imported Page-post review queue.
-- BACKUP FIRST. Safe additive migration; run once only.
USE commerce_bot;

CREATE TABLE IF NOT EXISTS product_ad_schedules (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  product_id BIGINT UNSIGNED NOT NULL,
  is_enabled TINYINT(1) NOT NULL DEFAULT 0,
  publish_time TIME NOT NULL DEFAULT '09:00:00',
  last_run_date DATE NULL,
  last_attempt_date DATE NULL,
  last_campaign_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_product_ad_schedule (product_id),
  CONSTRAINT fk_ad_schedule_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS facebook_post_imports (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  facebook_post_id VARCHAR(180) NOT NULL,
  post_url TEXT NULL,
  post_message TEXT NULL,
  image_url TEXT NULL,
  ai_extracted_json JSON NULL,
  import_status ENUM('new','reviewed','converted','ignored') NOT NULL DEFAULT 'new',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_import_post (facebook_post_id)
);

-- Customer identity and checkout profile (existing customer rows are preserved).
ALTER TABLE customers
  ADD COLUMN client_code VARCHAR(32) NULL,
  ADD COLUMN full_name VARCHAR(180) NULL,
  ADD COLUMN phone VARCHAR(40) NULL,
  ADD COLUMN delivery_address TEXT NULL,
  ADD COLUMN preferred_language VARCHAR(8) NULL,
  ADD UNIQUE KEY uniq_customer_code (client_code);

UPDATE customers SET client_code=CONCAT('CL-',LPAD(id,7,'0')) WHERE client_code IS NULL;
