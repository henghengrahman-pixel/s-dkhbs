CREATE TABLE IF NOT EXISTS toge_devices (
  id uuid PRIMARY KEY,
  name varchar(80) NOT NULL,
  manufacturer varchar(80),
  model varchar(80),
  android_version varchar(80),
  apk_version varchar(80),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS toge_connections (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id uuid NOT NULL REFERENCES toge_devices(id) ON DELETE CASCADE,
  control_permitted boolean NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  close_reason varchar(40)
);

CREATE INDEX IF NOT EXISTS toge_connections_device_time
  ON toge_connections (device_id, opened_at DESC);
CREATE INDEX IF NOT EXISTS toge_connections_open
  ON toge_connections (id) WHERE closed_at IS NULL;

CREATE TABLE IF NOT EXISTS toge_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event varchar(40) NOT NULL,
  device_id uuid REFERENCES toge_devices(id) ON DELETE SET NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS toge_audit_time ON toge_audit (occurred_at DESC);
