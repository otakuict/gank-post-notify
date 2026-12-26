CREATE TABLE IF NOT EXISTS sheet_watches (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    url text NOT NULL UNIQUE,
    header_row integer,
    snapshot jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_checked_at timestamptz NOT NULL DEFAULT now(),
    next_check_at timestamptz NOT NULL DEFAULT (now() + interval '15 minutes'),
    last_error text
);

CREATE INDEX IF NOT EXISTS sheet_watches_due ON sheet_watches (next_check_at, id);

ALTER TABLE sheet_watches ADD COLUMN IF NOT EXISTS names text[] NOT NULL DEFAULT '{}';
ALTER TABLE sheet_watches ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'google-sheet';
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'sheet_watches'::regclass AND conname = 'sheet_watches_header_row_check'
    ) THEN
        ALTER TABLE sheet_watches DROP CONSTRAINT sheet_watches_header_row_check;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'sheet_watches'::regclass AND conname = 'sheet_watches_header_row_range'
    ) THEN
        ALTER TABLE sheet_watches ADD CONSTRAINT sheet_watches_header_row_range CHECK (header_row BETWEEN 0 AND 1000);
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS sheet_notification_outbox (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    watch_id integer NOT NULL REFERENCES sheet_watches(id) ON DELETE CASCADE,
    message text NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now()
);
