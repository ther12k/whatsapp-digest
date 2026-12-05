-- 0009 — audit columns for a digest generation run.
--
-- Digest generation is an explicit, operator-started job (API button or
-- CLI). Each run records which model actually answered each stage and
-- what it cost in tokens, so a stored digest can never look as if a
-- model produced it when none did, and so the model can be changed in
-- Settings without a redeploy while the audit trail stays intact.
--
-- Token counts are the provider's own `usage` numbers, copied verbatim.
-- They are NULL when the provider did not report usage — never estimated.
ALTER TABLE digest_jobs ADD COLUMN chat_jid TEXT;
ALTER TABLE digest_jobs ADD COLUMN period TEXT;
ALTER TABLE digest_jobs ADD COLUMN provider TEXT;
ALTER TABLE digest_jobs ADD COLUMN model TEXT;
ALTER TABLE digest_jobs ADD COLUMN usage_prompt_tokens INTEGER;
ALTER TABLE digest_jobs ADD COLUMN usage_completion_tokens INTEGER;
