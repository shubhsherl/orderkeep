-- Structured shipment tracking on orders (Phase 4). Kept as plain nullable columns, not a free-text
-- note, so a future notification template (Phase 6: "your order has shipped, track it here") has a
-- real URL/reference to put in the message instead of parsing one back out of admin prose.
ALTER TABLE orders ADD COLUMN tracking_courier TEXT;
ALTER TABLE orders ADD COLUMN tracking_reference TEXT;
ALTER TABLE orders ADD COLUMN tracking_url TEXT;
