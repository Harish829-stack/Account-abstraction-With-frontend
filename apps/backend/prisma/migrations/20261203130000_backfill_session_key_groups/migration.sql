-- Agents created together before groupId existed: group the ones that share a name on the same smart account and
-- were created within 5 minutes of each other (one setup form creates them back to back), so the owner sees one
-- assistant. Unnamed rows and rows that already have a groupId are left alone.
WITH ordered AS (
  SELECT
    id,
    "smartAccountId",
    lower(name) AS lname,
    "createdAt",
    CASE
      WHEN lag("createdAt") OVER w IS NULL THEN 1
      WHEN "createdAt" - lag("createdAt") OVER w > interval '5 minutes' THEN 1
      ELSE 0
    END AS starts_group
  FROM "SessionKey"
  WHERE "groupId" IS NULL AND name IS NOT NULL
  WINDOW w AS (PARTITION BY "smartAccountId", lower(name) ORDER BY "createdAt", id)
),
numbered AS (
  SELECT
    id,
    "smartAccountId",
    lname,
    sum(starts_group) OVER (PARTITION BY "smartAccountId", lname ORDER BY "createdAt", id) AS n
  FROM ordered
)
UPDATE "SessionKey" AS s
SET "groupId" = 'legacy-' || md5(numbered."smartAccountId"::text || '|' || numbered.lname || '|' || numbered.n::text)
FROM numbered
WHERE s.id = numbered.id;
