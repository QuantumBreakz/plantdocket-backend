#!/bin/sh
# Dev/CI only: one PostgreSQL instance, one database per service, separate
# migration and runtime roles, and an environment marker the migrator and
# services must match before touching data (docs/delivery/01-production-to-staging.md).
# Staging and production databases are provisioned by the site, not by this script.
set -eu

ENVIRONMENT="${PD_ENVIRONMENT:?set PD_ENVIRONMENT}"
INSTALLATION="${PD_INSTALLATION_ID:?set PD_INSTALLATION_ID}"

for svc in library transfer sharing audit web; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
CREATE ROLE ${svc}_migrator LOGIN PASSWORD 'dev_${svc}_migrator';
CREATE ROLE ${svc}_app LOGIN PASSWORD 'dev_${svc}_app';
CREATE DATABASE ${svc} OWNER ${svc}_migrator;
REVOKE ALL ON DATABASE ${svc} FROM PUBLIC;
GRANT CONNECT ON DATABASE ${svc} TO ${svc}_migrator, ${svc}_app;
SQL
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$svc" <<SQL
ALTER SCHEMA public OWNER TO ${svc}_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ${svc}_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ${svc}_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${svc}_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ${svc}_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ${svc}_app;

CREATE SCHEMA pd_meta AUTHORIZATION $POSTGRES_USER;
CREATE TABLE pd_meta.environment (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  environment text NOT NULL,
  installation_id text NOT NULL
);
INSERT INTO pd_meta.environment (environment, installation_id) VALUES ('${ENVIRONMENT}', '${INSTALLATION}');
GRANT USAGE ON SCHEMA pd_meta TO ${svc}_migrator, ${svc}_app;
GRANT SELECT ON pd_meta.environment TO ${svc}_migrator, ${svc}_app;
SQL
done
