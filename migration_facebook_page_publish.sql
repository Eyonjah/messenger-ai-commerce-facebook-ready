ALTER TABLE ad_campaigns MODIFY status ENUM('draft','ready','published_manually','published_page') NOT NULL DEFAULT 'draft';
ALTER TABLE ad_campaigns ADD COLUMN page_post_id VARCHAR(120) NULL;
ALTER TABLE ad_campaigns ADD COLUMN page_published_at TIMESTAMP NULL;
