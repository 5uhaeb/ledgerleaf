ALTER TABLE imports ADD COLUMN source_bytes integer CHECK (source_bytes BETWEEN 0 AND 12582912);
