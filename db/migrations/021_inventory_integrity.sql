ALTER TABLE inventory_movements
  DROP CONSTRAINT inventory_movements_state_shape_check,
  DROP CONSTRAINT inventory_movements_relation_shape_check,
  ADD CONSTRAINT inventory_movements_state_shape_check
    CHECK ((
      (movement_type = 'initial_stock' AND from_state IS NULL AND to_state = 'available')
      OR (movement_type = 'reserve' AND from_state = 'available' AND to_state = 'reserved')
      OR (movement_type = 'release_reservation' AND from_state = 'reserved' AND to_state = 'available')
      OR (movement_type = 'handover_to_courier' AND from_state = 'reserved' AND to_state = 'at_courier')
      OR (movement_type = 'delivered' AND from_state = 'at_courier' AND to_state IS NULL)
      OR (movement_type = 'receive_return' AND from_state = 'at_courier' AND to_state = 'physically_received')
      OR (movement_type = 'make_available' AND from_state = 'physically_received' AND to_state = 'available')
      OR (movement_type = 'scrap' AND from_state IN ('available', 'physically_received') AND to_state = 'scrapped')
    ) IS TRUE) NOT VALID,
  ADD CONSTRAINT inventory_movements_relation_shape_check
    CHECK ((
      (movement_type = 'initial_stock' AND order_id IS NULL AND delivery_id IS NULL)
      OR (movement_type IN ('reserve', 'release_reservation') AND order_id IS NOT NULL AND delivery_id IS NULL)
      OR (movement_type IN ('handover_to_courier', 'delivered', 'receive_return', 'make_available') AND order_id IS NOT NULL AND delivery_id IS NOT NULL)
      OR (movement_type = 'scrap' AND (
        (from_state = 'physically_received' AND order_id IS NOT NULL AND delivery_id IS NOT NULL)
        OR (from_state = 'available' AND delivery_id IS NULL)
      ))
    ) IS TRUE) NOT VALID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM inventory_movements
    WHERE NOT ((
      (movement_type = 'initial_stock' AND from_state IS NULL AND to_state = 'available')
      OR (movement_type = 'reserve' AND from_state = 'available' AND to_state = 'reserved')
      OR (movement_type = 'release_reservation' AND from_state = 'reserved' AND to_state = 'available')
      OR (movement_type = 'handover_to_courier' AND from_state = 'reserved' AND to_state = 'at_courier')
      OR (movement_type = 'delivered' AND from_state = 'at_courier' AND to_state IS NULL)
      OR (movement_type = 'receive_return' AND from_state = 'at_courier' AND to_state = 'physically_received')
      OR (movement_type = 'make_available' AND from_state = 'physically_received' AND to_state = 'available')
      OR (movement_type = 'scrap' AND from_state IN ('available', 'physically_received') AND to_state = 'scrapped')
    ) IS TRUE)
  ) THEN
    ALTER TABLE inventory_movements VALIDATE CONSTRAINT inventory_movements_state_shape_check;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM inventory_movements
    WHERE NOT ((
      (movement_type = 'initial_stock' AND order_id IS NULL AND delivery_id IS NULL)
      OR (movement_type IN ('reserve', 'release_reservation') AND order_id IS NOT NULL AND delivery_id IS NULL)
      OR (movement_type IN ('handover_to_courier', 'delivered', 'receive_return', 'make_available') AND order_id IS NOT NULL AND delivery_id IS NOT NULL)
      OR (movement_type = 'scrap' AND (
        (from_state = 'physically_received' AND order_id IS NOT NULL AND delivery_id IS NOT NULL)
        OR (from_state = 'available' AND delivery_id IS NULL)
      ))
    ) IS TRUE)
  ) THEN
    ALTER TABLE inventory_movements VALIDATE CONSTRAINT inventory_movements_relation_shape_check;
  END IF;
END;
$$;
