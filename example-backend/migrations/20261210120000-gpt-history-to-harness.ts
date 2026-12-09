import type {GptHistoryMigrationHelpers} from "@terreno/ai/migrations/gptHistoryToHarness";
import type {MigrationContext} from "@terreno/api";

export const id = "20261210120000-gpt-history-to-harness";

const BATCH_SIZE = 100;

/**
 * The migration helpers of `@terreno/ai`. The production image runs a compiled backend with no
 * `node_modules`, so this file (loaded from disk) cannot import the package there: it reads the
 * helpers the running backend registered when it loaded `@terreno/ai`. The migrate CLI, which
 * runs from the workspace without the backend, imports them.
 */
const helpers = async (): Promise<GptHistoryMigrationHelpers> => {
  const registered = (globalThis as Record<symbol, unknown>)[
    Symbol.for("@terreno/ai/migrations/gptHistoryToHarness")
  ] as GptHistoryMigrationHelpers | undefined;
  return registered ?? import("@terreno/ai/migrations/gptHistoryToHarness");
};

export const up = async (ctx: MigrationContext): Promise<void> => {
  const db = ctx.mongoose.connection.db;
  if (!db) {
    throw new Error("No database connection");
  }
  const {migrateGptHistoriesToHarness} = await helpers();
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
  const {revertGptHistoryMigration} = await helpers();
  const result = await revertGptHistoryMigration({dryRun: ctx.dryRun});
  ctx.logger.info(`GptHistory to harness down: ${result.reverted} reverted, ${result.kept} kept`);
  if (result.kept > 0) {
    ctx.logger.warn(
      `${result.kept} migrated conversations have turns on the harness and were left in place`
    );
  }
};
