import { createPool, Pool, PoolConnection, FieldPacket } from "mysql2/promise";
import type { Connection as CoreConnection } from "mysql2";
import {
  QueryRequest,
  QueryResult as AgentQueryResult,
  SchemaRequest,
  SchemaResult,
  TableSchema,
  HealthCheckRequest,
  HealthCheckResult,
} from "../types";
import { logger } from "../utils/logger";
import { createAgentRowCollector, resolveMaxRows } from "./query-result-policy";
import {
  MYSQL_ANALYZED_SQL_MODE,
  resolveMysqlColumnOrigins,
  verifyMysqlTokenOrigins,
} from "./mysql-provenance";

const READ_STATEMENT = /^(?:select|with|values|table)\b/i;

function stripTrailingSemicolon(sql: string): string {
  return sql
    .trim()
    .replace(
      /;(?=(?:\s|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*$)/,
      "",
    );
}

function sslFromUrl(url: URL) {
  const mode = (
    url.searchParams.get("ssl") ??
    url.searchParams.get("sslmode") ??
    ""
  ).toLowerCase();
  if (["false", "disable", "disabled", "0"].includes(mode)) return undefined;
  if (
    ["verify-full", "verify-ca", "verify_identity", "verify_ca"].includes(mode)
  )
    return { rejectUnauthorized: true };
  if (["true", "require", "required", "1"].includes(mode))
    return { rejectUnauthorized: false };
  // Default: try TLS without pinning, like the direct MySQL source path.
  return { rejectUnauthorized: false };
}

export function mysqlDatabaseName(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!database)
    throw new Error(
      "MySQL URL must include a database name, e.g. mysql://user:pass@host:3306/shop",
    );
  return database;
}

/**
 * Local MySQL driver for the agent. Same contract as the PostgreSQL
 * DatabaseService: the cloud sends SQL with `?` placeholders, the agent runs
 * it against the database named in --db and returns rows as arrays.
 */
export class MysqlDatabaseService {
  readonly dialect = "mysql" as const;
  private pool: Pool | null = null;
  private readonly database: string;

  constructor(
    private readonly databaseUrl: string,
    private readonly readOnlyCeiling = false,
  ) {
    this.database = mysqlDatabaseName(databaseUrl);
  }

  private getPool(): Pool {
    if (!this.pool) {
      const url = new URL(this.databaseUrl);
      this.pool = createPool({
        host: url.hostname,
        port: url.port ? Number(url.port) : 3306,
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database: this.database,
        ssl: sslFromUrl(url),
        // MySQL 8 caching_sha2_password over plain TCP needs the server key.
        // Only allowed when the URL opts in, because the key is unauthenticated.
        allowPublicKeyRetrieval:
          url.searchParams.get("allowPublicKeyRetrieval") === "true",
        connectionLimit: 5,
        connectTimeout: 10_000,
        multipleStatements: false,
        supportBigNumbers: true,
        bigNumberStrings: true,
        dateStrings: true,
        decimalNumbers: false,
        charset: "utf8mb4",
        timezone: "Z",
      });
    }
    return this.pool;
  }

  async preflight(): Promise<void> {
    const [rows] = await this.getPool().query("SELECT 1 AS ok");
    if (Number((rows as Array<{ ok: unknown }>)[0]?.ok) !== 1)
      throw new Error("unexpected query result");
  }

  async executeQuery(
    request: QueryRequest,
    authorize?: () => Promise<boolean>,
  ): Promise<AgentQueryResult> {
    const startTime = Date.now();
    const { queryId, params, timeoutMs = 30000 } = request;
    const readOnly = this.readOnlyCeiling || request.readOnly !== false;
    const maxRows = resolveMaxRows(request.maxRows);
    const includeProvenance = request.includeProvenance === true;
    const clampedTimeout = Math.max(
      1000,
      Math.min(600_000, Math.floor(timeoutMs)),
    );
    const deadline = Math.min(
      startTime + clampedTimeout,
      request.deadlineAt ?? Infinity,
    );
    const remaining = () => {
      const ms = Math.floor(deadline - Date.now());
      if (!Number.isFinite(ms) || ms < 1)
        throw new Error("Query deadline expired");
      return ms;
    };

    logger.info(`Executing query ${queryId}`);
    let conn: PoolConnection | undefined;
    let inTransaction = false;
    let commitStarted = false;
    let destroy = false;
    let sessionSqlMode: string | undefined;
    try {
      conn = await this.getPool().getConnection();
      const sql = stripTrailingSemicolon(request.sql);
      if (readOnly && !READ_STATEMENT.test(sql)) {
        throw new Error(
          "Read-only tunnel queries must be SELECT, WITH, VALUES, or TABLE statements",
        );
      }
      await conn.query(`SET SESSION max_execution_time = ${remaining()}`);
      if (includeProvenance) {
        // Quotes and backslashes must mean what the cloud's analysis assumed.
        const [mode] = await conn.query("SELECT @@SESSION.sql_mode AS m");
        sessionSqlMode = String((mode as Array<{ m: unknown }>)[0]?.m ?? "");
        await conn.query(MYSQL_ANALYZED_SQL_MODE);
      }
      await conn.query(
        readOnly ? "START TRANSACTION READ ONLY" : "START TRANSACTION",
      );
      inTransaction = true;
      const catalog = async (text: string, values: unknown[]) => {
        const [rows] = await conn!.query({
          sql: text,
          values,
          timeout: remaining(),
        });
        return rows as Record<string, unknown>[];
      };
      if (request.originGroups !== undefined) {
        if (
          !includeProvenance ||
          !request.authorizationId ||
          !authorize ||
          !(await authorize())
        )
          throw new Error("Protected authorization expired");
        await verifyMysqlTokenOrigins(request.originGroups, catalog);
      }

      const collector = createAgentRowCollector<unknown[]>(maxRows);
      let fields: FieldPacket[] = [];
      let affectedRows = 0;
      let overflow = false;
      const core = (conn as unknown as { connection: CoreConnection })
        .connection;
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve();
        };
        const timer = setTimeout(() => {
          destroy = true;
          finish(new Error("Query timed out"));
        }, remaining());
        const query = core.query({
          sql,
          values: params ?? [],
          rowsAsArray: true,
        });
        query.on("fields", (packet: FieldPacket[]) => {
          fields = packet ?? [];
        });
        query.on("result", (row: unknown) => {
          if (Array.isArray(row)) {
            if (overflow) return;
            collector.add(row);
            if (readOnly && collector.full()) {
              // Stop reading a huge result; the read-only transaction is discarded.
              overflow = true;
              destroy = true;
              core.destroy();
              finish();
            }
          } else if (row && typeof row === "object" && "affectedRows" in row) {
            affectedRows +=
              Number((row as { affectedRows: number }).affectedRows) || 0;
          }
        });
        query.on("error", (error: Error) => finish(error));
        query.on("end", () => finish());
      });

      // After an overflow the session is gone; catalog reads use the pool.
      const provenance = includeProvenance
        ? await resolveMysqlColumnOrigins(
            fields.map((field) => ({
              name: field.name,
              db: field.db,
              orgTable: field.orgTable,
              orgName: field.orgName,
              columnType: field.columnType,
              characterSet: field.characterSet,
            })),
            destroy
              ? async (text, values) => {
                  const [rows] = await this.getPool().query({
                    sql: text,
                    values,
                    timeout: remaining(),
                  });
                  return rows as Record<string, unknown>[];
                }
              : catalog,
          )
        : undefined;
      const response: AgentQueryResult = {
        queryId,
        success: true,
        rows: [],
        fields: provenance ?? fields.map((field) => ({ name: field.name })),
        ...(includeProvenance ? { provenanceV1: true } : {}),
        rowCount: 0,
        truncated: false,
        duration: 0,
      };
      const capped = collector.finish();
      if (!destroy) {
        commitStarted = true;
        await conn.query(readOnly ? "ROLLBACK" : "COMMIT");
      }
      inTransaction = false;

      const duration = Date.now() - startTime;
      logger.info(`Query ${queryId} ok`, {
        duration,
        rowCount: capped.rows.length,
      });
      return {
        ...response,
        rows: capped.rows,
        rowCount: readOnly || fields.length ? capped.rows.length : affectedRows,
        truncated: capped.truncated || overflow,
        duration,
      };
    } catch (error) {
      const duration = Date.now() - startTime;
      const unknownWriteOutcome = commitStarted && inTransaction && !readOnly;
      destroy = destroy || commitStarted;
      const errorMessage = unknownWriteOutcome
        ? "Write outcome unknown: COMMIT may have succeeded. Check the data before retrying."
        : includeProvenance
          ? "Protected query failed"
          : error instanceof Error
            ? error.message
            : "Unknown error";
      logger.error(`Query ${queryId} failed`, {
        error: errorMessage,
        duration,
      });
      return {
        queryId,
        success: false,
        error: errorMessage,
        ...(unknownWriteOutcome ? { terminalState: "uncertain" as const } : {}),
        duration,
      };
    } finally {
      if (conn) {
        if (destroy) conn.destroy();
        else {
          if (inTransaction) await conn.query("ROLLBACK").catch(() => {});
          await conn
            .query("SET SESSION max_execution_time = 0")
            .catch(() => {});
          const restored =
            sessionSqlMode === undefined ||
            (await conn
              .query("SET SESSION sql_mode = ?", [sessionSqlMode])
              .then(
                () => true,
                () => false,
              ));
          if (restored) conn.release();
          else conn.destroy();
        }
      }
    }
  }

  async extractSchema(request: SchemaRequest): Promise<SchemaResult> {
    const startTime = Date.now();
    const { requestId } = request;
    logger.info(`Extracting schema (request=${requestId})`);
    try {
      const tables = await this.extractTables();
      const duration = Date.now() - startTime;
      logger.info("Schema extraction completed", {
        duration,
        tableCount: tables.length,
      });
      return {
        requestId,
        success: true,
        schema: {
          dialect: "mysql",
          tables,
          extractedAt: new Date().toISOString(),
        },
        duration,
      };
    } catch (error) {
      const duration = Date.now() - startTime;
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";
      logger.error("Schema extraction failed", { error: errorMessage });
      return { requestId, success: false, error: errorMessage, duration };
    }
  }

  async checkHealth(request: HealthCheckRequest): Promise<HealthCheckResult> {
    const startTime = Date.now();
    try {
      await this.getPool().query("SELECT 1");
      return {
        requestId: request.requestId,
        success: true,
        latency: Date.now() - startTime,
      };
    } catch (error) {
      return {
        requestId: request.requestId,
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  }

  private async extractTables(): Promise<TableSchema[]> {
    const pool = this.getPool();
    const db = this.database;
    const [columns] = await pool.query(
      `SELECT c.table_name AS table_name, c.column_name AS column_name, c.column_type AS column_type,
              c.data_type AS data_type, c.is_nullable AS is_nullable, c.column_default AS column_default,
              c.column_comment AS column_comment
       FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema = ? AND t.table_type IN ('BASE TABLE', 'VIEW')
       ORDER BY c.table_name, c.ordinal_position`,
      [db],
    );
    const tables = new Map<string, TableSchema>();
    for (const row of columns as Array<Record<string, string | null>>) {
      const name = String(row.table_name);
      if (!tables.has(name))
        tables.set(name, { name, schema: db, columns: [] });
      tables.get(name)!.columns.push({
        name: String(row.column_name),
        type: String(row.column_type || row.data_type),
        nullable: row.is_nullable === "YES",
        default: row.column_default ?? undefined,
        comment: row.column_comment || undefined,
      });
    }

    const [privileges] = await pool.query(
      `SELECT table_name AS table_name, privilege_type AS privilege_type
         FROM information_schema.table_privileges WHERE table_schema = ?
       UNION ALL
       SELECT NULL, privilege_type FROM information_schema.schema_privileges WHERE table_schema = ?
       UNION ALL
       SELECT NULL, privilege_type FROM information_schema.user_privileges`,
      [db, db],
    );
    const global = new Set<string>();
    const perTable = new Map<string, Set<string>>();
    for (const row of privileges as Array<{
      table_name: string | null;
      privilege_type: string;
    }>) {
      const privilege = String(row.privilege_type).toUpperCase();
      if (row.table_name === null) global.add(privilege);
      else {
        if (!perTable.has(row.table_name))
          perTable.set(row.table_name, new Set());
        perTable.get(row.table_name)!.add(privilege);
      }
    }
    for (const table of tables.values()) {
      const has = (p: string) =>
        global.has(p) || perTable.get(table.name)?.has(p) === true;
      table.privileges = {
        select: has("SELECT"),
        insert: has("INSERT"),
        update: has("UPDATE"),
        delete: has("DELETE"),
      };
    }

    const [keys] = await pool.query(
      `SELECT table_name AS table_name, constraint_name AS constraint_name, column_name AS column_name,
              referenced_table_name AS referenced_table_name, referenced_column_name AS referenced_column_name
       FROM information_schema.key_column_usage
       WHERE table_schema = ?
       ORDER BY table_name, constraint_name, ordinal_position`,
      [db],
    );
    for (const row of keys as Array<Record<string, string | null>>) {
      const table = tables.get(String(row.table_name));
      if (!table) continue;
      if (row.constraint_name === "PRIMARY") {
        (table.primaryKey ??= []).push(String(row.column_name));
      } else if (row.referenced_table_name) {
        table.foreignKeys ??= [];
        let fk = table.foreignKeys.find((f) => f.name === row.constraint_name);
        if (!fk) {
          fk = {
            name: String(row.constraint_name),
            columns: [],
            referencedTable: String(row.referenced_table_name),
            referencedColumns: [],
          };
          table.foreignKeys.push(fk);
        }
        fk.columns.push(String(row.column_name));
        fk.referencedColumns.push(String(row.referenced_column_name));
      }
    }

    const [indexes] = await pool.query(
      `SELECT table_name AS table_name, index_name AS index_name, column_name AS column_name,
              non_unique AS non_unique
       FROM information_schema.statistics
       WHERE table_schema = ?
       ORDER BY table_name, index_name, seq_in_index`,
      [db],
    );
    for (const row of indexes as Array<{
      table_name: string;
      index_name: string;
      column_name: string;
      non_unique: number | string;
    }>) {
      const table = tables.get(row.table_name);
      if (!table) continue;
      table.indexes ??= [];
      let index = table.indexes.find((i) => i.name === row.index_name);
      if (!index) {
        index = {
          name: row.index_name,
          columns: [],
          unique: Number(row.non_unique) === 0,
        };
        table.indexes.push(index);
      }
      if (row.column_name) index.columns.push(row.column_name);
    }

    return [...tables.values()];
  }

  async closeAll(): Promise<void> {
    if (!this.pool) return;
    logger.info("Closing local database pool");
    await this.pool
      .end()
      .catch((error) => logger.error("Error closing pool", { error }));
    this.pool = null;
  }
}
