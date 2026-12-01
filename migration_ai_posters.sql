USE commerce_bot;

CREATE TABLE IF NOT EXISTS poster_assets (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  product_id BIGINT UNSIGNED NOT NULL,
  title VARCHAR(220) NOT NULL,
  public_id VARCHAR(255) NOT NULL UNIQUE,
  image_url TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  INDEX idx_poster_expiry (expires_at),
  INDEX idx_poster_product (product_id),
  CONSTRAINT fk_poster_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);
