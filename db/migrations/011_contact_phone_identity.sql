ALTER TABLE contacts
  ADD COLUMN phone_normalized text;

CREATE FUNCTION normalize_md_contact_phone(input_phone text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
  compact_phone text;
  national_number text;
BEGIN
  IF input_phone !~ '^[+0-9 ()./-]+$' THEN
    RAISE EXCEPTION USING
      MESSAGE = 'invalid_contact_phone',
      ERRCODE = '22023';
  END IF;

  compact_phone := regexp_replace(input_phone, '[ ()./-]+', '', 'g');

  IF left(compact_phone, 4) = '+373'
     AND substr(compact_phone, 5) ~ '^[0-9]{8}$' THEN
    national_number := substr(compact_phone, 5);
  ELSIF compact_phone ~ '^00373[0-9]{8}$' THEN
    national_number := substr(compact_phone, 6);
  ELSIF compact_phone ~ '^373[0-9]{8}$' THEN
    national_number := substr(compact_phone, 4);
  ELSIF compact_phone ~ '^0[0-9]{8}$' THEN
    national_number := substr(compact_phone, 2);
  ELSIF compact_phone ~ '^[0-9]{8}$' THEN
    national_number := compact_phone;
  ELSE
    RAISE EXCEPTION USING
      MESSAGE = 'invalid_contact_phone',
      ERRCODE = '22023';
  END IF;

  RETURN '373' || national_number;
END;
$$;

DO $$
DECLARE
  legacy_contact record;
BEGIN
  FOR legacy_contact IN
    SELECT id, phone
    FROM contacts
    WHERE phone IS NOT NULL AND btrim(phone) <> ''
  LOOP
    BEGIN
      PERFORM normalize_md_contact_phone(legacy_contact.phone);
    EXCEPTION WHEN SQLSTATE '22023' THEN
      RAISE EXCEPTION
        'migration 011 cannot normalize legacy contact phone (contact_id=%)',
        legacy_contact.id
        USING ERRCODE = '22023';
    END;
  END LOOP;
END;
$$;

UPDATE contacts
SET phone_normalized = CASE
  WHEN phone IS NULL OR btrim(phone) = '' THEN NULL
  ELSE normalize_md_contact_phone(phone)
END;

ALTER TABLE contacts
  ADD CONSTRAINT contacts_phone_normalized_format_check
  CHECK (
    phone_normalized IS NULL
    OR phone_normalized ~ '^373[0-9]{8}$'
  );

CREATE FUNCTION set_contact_phone_normalized()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.phone IS NULL OR btrim(NEW.phone) = '' THEN
    NEW.phone_normalized := NULL;
  ELSE
    NEW.phone_normalized := normalize_md_contact_phone(NEW.phone);
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER contacts_phone_normalized_before_write
BEFORE INSERT OR UPDATE ON contacts
FOR EACH ROW
EXECUTE FUNCTION set_contact_phone_normalized();

CREATE INDEX contacts_phone_normalized_idx
  ON contacts (phone_normalized)
  WHERE phone_normalized IS NOT NULL;
