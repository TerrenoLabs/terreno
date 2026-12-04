import {
  migrateGptHistoriesToHarness,
  revertGptHistoryMigration,
} from "@terreno/ai/migrations/gptHistoryToHarness";
import type {MigrationContext} from "@terreno/api";

export const id = "20261210120000-gpt-history-to-harness";

const BATCH_SIZE = 100;

export const up = async (ctx: MigrationContext): Promise<void> => {
  const db = ctx.mongoose.connection.db;
  if (!db) {
    throw new Error("No database connection");
  }
  const result = await migrateGptHistoriesToHarness({
    batchSize: BATCH_SIZE,
    db,
    dryRun: ctx.dryRun,
  });
  ctx.logger.info(
    `GptHistory to harness: ${result.migrated} ${ctx.dryRun ? "would migrate" : "migrated"}, ${result.failed} failed`
  );
  if (result.failed > 0) {
    throw new Error(`${result.failed} GptHistory documents failed to migrate; rerun to retry`);
  }
};

/** Irreversible for a conversation the harness has written to since; those are kept and reported. */
export const down = async (ctx: MigrationContext): Promise<void> => {
  const result = await revertGptHistoryMigration({dryRun: ctx.dryRun});
  ctx.logger.info(`GptHistory to harness down: ${result.reverted} reverted, ${result.kept} kept`);
  if (result.kept > 0) {
    ctx.logger.warn(
      `${result.kept} migrated conversations have turns on the harness and were left in place`
    );
  }
};
