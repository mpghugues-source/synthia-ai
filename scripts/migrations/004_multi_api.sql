-- Synthia 004: several API keys per AI provider ("multi-API").
-- A user can add many keys for the same provider (e.g. two OpenAI keys: personal + client), give each a name,
-- choose the default one, and Synthia automatically switches to the next key when one is refused,
-- out of credit or rate-limited.

-- 1. Drop the one-key-per-provider rule. A plain index on user_id is added first, because the
--    foreign key fk_ai_user needs an index starting with user_id once the unique key is gone.
ALTER TABLE ai_connections ADD INDEX ix_ai_user_provider (user_id, provider);
ALTER TABLE ai_connections DROP INDEX uq_ai_user_provider;

-- 2. New columns
ALTER TABLE ai_connections
  ADD COLUMN IF NOT EXISTS label      VARCHAR(60)  NULL AFTER provider,
  ADD COLUMN IF NOT EXISTS base_url   VARCHAR(255) NULL AFTER label,         -- provider 'custom': any OpenAI-compatible AI (Agnes…)
  ADD COLUMN IF NOT EXISTS key_fp     CHAR(64)     NULL AFTER key_hint,      -- SHA-256 of the key: detects a key added twice
  ADD COLUMN IF NOT EXISTS is_default TINYINT(1)   NOT NULL DEFAULT 0 AFTER key_fp,
  ADD COLUMN IF NOT EXISTS last_error VARCHAR(200) NULL,
  ADD COLUMN IF NOT EXISTS failed_at  DATETIME     NULL;

-- 3. Existing keys become the default key of their provider
UPDATE ai_connections SET is_default = 1;

-- 4. Video generations remember which key started them (polling must use the same key)
ALTER TABLE ai_generations ADD COLUMN IF NOT EXISTS connection_id INT NULL AFTER provider;

-- 5. New kinds of projects: viral voice-overs (from a text, a voice or a video) and the editing studio (montage)
ALTER TABLE projects MODIFY COLUMN mode ENUM('ai','manual','narration','import','generated','voiceover','montage') NOT NULL DEFAULT 'ai';
