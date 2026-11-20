ALTER TABLE payment_matches
  DISABLE TRIGGER payment_matches_immutable;

UPDATE payment_matches
SET reason_code = 'legacy_unresolved'
WHERE status = 'exception'
  AND order_id IS NULL;

ALTER TABLE payment_matches
  ENABLE TRIGGER payment_matches_immutable;

ALTER TABLE payment_matches
  DROP CONSTRAINT payment_matches_exception_fields_check,
  ADD CONSTRAINT payment_matches_exception_fields_check
    CHECK (
      status <> 'exception'
      OR (
        reason_code IS NOT NULL
        AND (
          (reason_code = 'legacy_unresolved' AND order_id IS NULL)
          OR (
            reason_code <> 'legacy_unresolved'
            AND order_id IS NOT NULL
            AND difference_amount IS NOT NULL
            AND (
              (reason_code = 'delivery_missing' AND delivery_id IS NULL)
              OR (reason_code <> 'delivery_missing' AND delivery_id IS NOT NULL)
            )
          )
        )
      )
    );
