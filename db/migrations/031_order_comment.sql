-- B05 pas 3: comentariul operatorului la comanda creată din formularul „Comandă nouă”.
-- Rămâne pe comandă, nu în `audit_log` (imuabil): scrierea în foaia CRM se poate relua din baza de date
-- cu exact același rând. Vânzătorul AI nu îl folosește; la comenzile lui rămâne NULL.
ALTER TABLE orders
  ADD COLUMN comment text
    CONSTRAINT orders_comment_non_blank CHECK (comment IS NULL OR comment ~ '[^[:space:]]');
