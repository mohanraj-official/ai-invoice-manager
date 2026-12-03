CREATE TABLE IF NOT EXISTS billing_email_imports (
  mailbox TEXT NOT NULL,
  message_id TEXT NOT NULL,
  part_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'imported', 'review', 'duplicate', 'retry', 'needs_upload')),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (mailbox, message_id, part_id)
);
