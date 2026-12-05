-- 0010 — per-call model attribution for digest runs.
--
-- model_provenance records the model that wrote the stored digest text
-- (the single call, or the synthesis pass of a chunked month). A chunked
-- month also runs per-chunk summaries, possibly with a different model —
-- those inputs were previously stored with no model attribution at all,
-- so Luna-written chunks feeding a GLM synthesis looked like "GLM wrote
-- the month". Each chunk row now carries its own provider/model/usage,
-- and digest_jobs.attempts keeps the ordered JSON log of every model
-- attempt (ok or failed) for forensics of fallback chains.
ALTER TABLE chunk_summaries ADD COLUMN window_id TEXT;
ALTER TABLE chunk_summaries ADD COLUMN chunk_index INTEGER;
ALTER TABLE chunk_summaries ADD COLUMN chunk_start TEXT;
ALTER TABLE chunk_summaries ADD COLUMN chunk_end TEXT;
ALTER TABLE chunk_summaries ADD COLUMN provider TEXT;
ALTER TABLE chunk_summaries ADD COLUMN model TEXT;
ALTER TABLE chunk_summaries ADD COLUMN usage_prompt_tokens INTEGER;
ALTER TABLE chunk_summaries ADD COLUMN usage_completion_tokens INTEGER;
ALTER TABLE digest_jobs ADD COLUMN attempts TEXT;
CREATE INDEX IF NOT EXISTS idx_chunk_summaries_window ON chunk_summaries(window_id);
