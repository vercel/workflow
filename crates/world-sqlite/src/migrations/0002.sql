-- experimental_rateLimit(): each key's next free slot (GCRA's tat), in
-- epoch microseconds. Keys are scoped to the World's tag ('' untagged),
-- like everything else a tagged World sees.
CREATE TABLE rate_limits (
  tag TEXT NOT NULL,
  key TEXT NOT NULL,
  tat_us INTEGER NOT NULL,
  PRIMARY KEY (tag, key)
) WITHOUT ROWID;
