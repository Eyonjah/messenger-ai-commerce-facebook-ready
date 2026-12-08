-- MVola OCR evidence + safe SMS auto-confirmation.
-- Run once on the existing TiDB/MySQL database before deploying this branch.
ALTER TABLE payment_sms
  MODIFY review_status ENUM('new','reviewed','linked','auto_paid') NOT NULL DEFAULT 'new',
  ADD COLUMN transaction_reference VARCHAR(80) NULL,
  ADD COLUMN parsed_json JSON NULL,
  ADD UNIQUE KEY uq_payment_sms_transaction_reference (transaction_reference);

CREATE TABLE IF NOT EXISTS payment_evidence (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  psid VARCHAR(100) NOT NULL,
  order_code VARCHAR(40) NULL,
  evidence_type ENUM('capture','reference') NOT NULL DEFAULT 'capture',
  image_url TEXT NULL,
  image_fingerprint CHAR(64) NULL,
  extracted_amount DECIMAL(12,2) NULL,
  extracted_reference VARCHAR(80) NULL,
  extracted_payer VARCHAR(180) NULL,
  extracted_phone VARCHAR(40) NULL,
  raw_json JSON NULL,
  review_status ENUM('awaiting_sms','matched','manual_review') NOT NULL DEFAULT 'awaiting_sms',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_payment_evidence_order (order_code),
  UNIQUE KEY uq_payment_evidence_reference (extracted_reference),
  UNIQUE KEY uq_payment_evidence_image (image_fingerprint),
  INDEX idx_payment_evidence_order_status (order_code,review_status),
  INDEX idx_payment_evidence_psid (psid,created_at)
);

ALTER TABLE orders ADD COLUMN admin_notified_at TIMESTAMP NULL DEFAULT NULL;
