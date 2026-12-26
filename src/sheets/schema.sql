CREATE TABLE IF NOT EXISTS sheet_watches (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    url text NOT NULL UNIQUE,
    header_row integer CHECK (header_row BETWEEN 1 AND 1000),
    snapshot jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_checked_at timestamptz NOT NULL DEFAULT now(),
    next_check_at timestamptz NOT NULL DEFAULT (now() + interval '15 minutes'),
    last_error text
);

CREATE INDEX IF NOT EXISTS sheet_watches_due ON sheet_watches (next_check_at, id);

CREATE TABLE IF NOT EXISTS sheet_notification_outbox (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    watch_id integer NOT NULL REFERENCES sheet_watches(id) ON DELETE CASCADE,
    message text NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now()
);
