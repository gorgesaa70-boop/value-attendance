-- rollback of 103_office_wifi.sql
ALTER TABLE work_locations DROP COLUMN IF EXISTS wifi_networks;
DELETE FROM schema_migrations WHERE name = '103_office_wifi.sql';
