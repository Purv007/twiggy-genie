-- Fuzzy name search ("prwan curry" -> "Prawn Curry", "Spice House 64") uses trigram indexes.
-- Drizzle does not manage extensions, so this migration is written by hand and must run first.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
