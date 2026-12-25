import "../load-env";
import { processCommand, runProcessCommand } from "../maps/layout-processes";
import { PostgresLayoutStore } from "../maps/postgres-layout-store";
import { Database } from "../persistence/database";

async function main() {
  const command = processCommand(process.argv.slice(2));
  if (!command) {
    console.error("Use list or release --confirm-stopped <exact-lowercase-uuid> after verifying the process stopped.");
    process.exitCode = 2;
    return;
  }
  const db = Database.fromEnv({ ...process.env, AUTO_MIGRATE: "false" });
  if (!db) {
    console.error("A configured DATABASE_URL is required.");
    process.exitCode = 2;
    return;
  }
  try {
    const lines = await runProcessCommand(new PostgresLayoutStore(db), command);
    console.log(lines.join("\n") || "No registrations.");
  } finally {
    await db.end();
  }
}

void main().catch(() => {
  console.error("Registration command failed. Verify the target database, schema and current registrations.");
  process.exitCode = 1;
});
