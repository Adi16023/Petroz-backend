-- Pump geofence (set by the dealer/manager) and the location each punch was made from.
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS geo_lat double precision;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS geo_lng double precision;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS geo_radius integer;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS geo_enforce boolean NOT NULL DEFAULT false;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS lat double precision;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS lng double precision;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS gps_accuracy real;
