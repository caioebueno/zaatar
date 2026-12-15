ALTER TABLE "Branch" ADD COLUMN "squareMenuId" TEXT;
ALTER TABLE "Branch" ADD COLUMN "squareMenuVersion" TEXT;

-- The fixed Square menu used to live on the built-in "default" Menu row.
-- Populate every existing branch with it.
UPDATE "Branch" b
SET
  "squareMenuId" = m."squareMenuId",
  "squareMenuVersion" = m."squareMenuVersion"
FROM "Menu" m
WHERE m."id" = 'default'
  AND m."squareMenuId" IS NOT NULL;

-- Clear it on the menu so the sync cleanup doesn't treat it as a stale menu.
UPDATE "Menu"
SET "squareMenuId" = NULL, "squareMenuVersion" = NULL
WHERE "id" = 'default'
  AND EXISTS (SELECT 1 FROM "Branch" WHERE "squareMenuId" IS NOT NULL);
