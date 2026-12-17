import { DatabaseService } from "./database.service";
import { MysqlDatabaseService } from "./mysql-database.service";

export type LocalDatabase = DatabaseService | MysqlDatabaseService;

export function databaseDialect(databaseUrl: string): "postgresql" | "mysql" {
  let protocol = "";
  try {
    protocol = new URL(databaseUrl).protocol;
  } catch {
    throw new Error("--db must be a postgresql:// or mysql:// URL");
  }
  if (protocol === "mysql:" || protocol === "mariadb:") return "mysql";
  if (protocol === "postgres:" || protocol === "postgresql:")
    return "postgresql";
  throw new Error("--db must be a postgresql:// or mysql:// URL");
}

export function createLocalDatabase(
  databaseUrl: string,
  readOnlyCeiling: boolean,
): LocalDatabase {
  return databaseDialect(databaseUrl) === "mysql"
    ? new MysqlDatabaseService(databaseUrl, readOnlyCeiling)
    : new DatabaseService(databaseUrl, readOnlyCeiling);
}
