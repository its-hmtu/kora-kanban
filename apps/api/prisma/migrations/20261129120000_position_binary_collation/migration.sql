-- Fractional-index keys (research B5) compare by code unit: "Z" < "a". The database's default
-- linguistic collation orders mixed-case keys differently, so the position columns use "C"
-- (binary), and the (…, position) indexes are rebuilt with it. Prisma does not model column
-- collation, so the schema files are unchanged.
DROP INDEX "Column_boardId_position_idx";
DROP INDEX "Card_columnId_position_idx";

ALTER TABLE "Column" ALTER COLUMN "position" SET DATA TYPE TEXT COLLATE "C";
ALTER TABLE "Card" ALTER COLUMN "position" SET DATA TYPE TEXT COLLATE "C";

CREATE INDEX "Column_boardId_position_idx" ON "Column"("boardId", "position");
CREATE INDEX "Card_columnId_position_idx" ON "Card"("columnId", "position");
