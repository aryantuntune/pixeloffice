import { Database } from "../persistence/database";
import { maintenanceRequest, maintainUserSchema } from "../persistence/maintain-users";

async function main() {
  const request = maintenanceRequest(process.argv.slice(2));
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error();
  const db = new Database({ connectionString, autoMigrate: false });
  try {
    const client = await db.connect();
    client.on("error", () => {});
    try {
      const state = await maintainUserSchema(client, request);
      console.log("User schema " + state);
    } catch (error) {
      // maintainUserSchema exposes only fixed diagnostic strings.
      console.error(error instanceof Error ? error.message : "User schema check failed");
      process.exitCode = 1;
    } finally {
      client.release(true);
    }
  } finally {
    await db.end();
  }
}

main().catch(() => {
  console.error("Check DATABASE_URL and arguments. Expected check|apply|restore-unique DATABASE SCHEMA");
  process.exitCode = 1;
});
