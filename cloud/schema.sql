-- Run once in the dedicated Fabula database using a migration role.
CREATE SCHEMA IF NOT EXISTS fabula_cloud;
CREATE TABLE IF NOT EXISTS fabula_cloud.workspace (
  id integer PRIMARY KEY CHECK (id = 1),
  revision bigint NOT NULL DEFAULT 1,
  data bytea NOT NULL,
  archive bytea NOT NULL,
  pulse jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
