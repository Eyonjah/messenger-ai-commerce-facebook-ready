-- Apply once AFTER migration_mvola_ocr_auto.sql.
-- Adds one-time proof enforcement and fulfillment notification tracking.
ALTER TABLE payment_evidence
  ADD COLUMN evidence_type ENUM('capture','reference') NOT NULL DEFAULT 'capture',
  ADD COLUMN image_fingerprint CHAR(64) NULL,
  ADD UNIQUE KEY uq_payment_evidence_order (order_code),
  ADD UNIQUE KEY uq_payment_evidence_reference (extracted_reference),
  ADD UNIQUE KEY uq_payment_evidence_image (image_fingerprint);

ALTER TABLE orders ADD COLUMN admin_notified_at TIMESTAMP NULL DEFAULT NULL;
