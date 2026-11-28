#!/bin/sh
# Creates one database per service with two roles each:
#   <svc>_owner : owns the schema, used only to run migrations
#   <svc>_app   : runtime role, DML only, can connect only to its own database
# No service role can connect to another service's database (data ownership is enforced, not just agreed).
set -eu
SECRET="${SERVICE_DB_SECRET:-devsecret}"
for svc in identity intake workflow certificate notification verification partner; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
CREATE ROLE ${svc}_owner LOGIN PASSWORD '${svc}_owner_${SECRET}';
CREATE ROLE ${svc}_app LOGIN PASSWORD '${svc}_app_${SECRET}';
CREATE DATABASE ${svc} OWNER ${svc}_owner;
REVOKE ALL ON DATABASE ${svc} FROM PUBLIC;
GRANT CONNECT ON DATABASE ${svc} TO ${svc}_app;
SQL
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$svc" <<SQL
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO ${svc}_owner;
GRANT USAGE ON SCHEMA public TO ${svc}_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ${svc}_owner IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${svc}_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ${svc}_owner IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${svc}_app;
SQL
done
