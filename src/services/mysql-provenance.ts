import type { QueryField } from "../types";
import type { TokenOrigin } from "./token-origin-proof";

/**
 * MySQL column provenance for PII filtering. MySQL has no column ids, so an
 * origin is the (database, table, column) the server reports for a result
 * column, plus the relation kind and a type id in the PostgreSQL numbering
 * result protection already uses (only scalar types can be looked up again
 * with a token).
 */

const BINARY_CHARSET = 63;
/** Not a scalar type token lookups accept. */
const OTHER_TYPE = 1_000_000;

/** mysql2 `columnType` (+ charset) to the PostgreSQL type id result protection knows. */
export function mysqlFieldTypeId(
  columnType: unknown,
  characterSet?: unknown,
): number {
  const binary = characterSet === BINARY_CHARSET;
  switch (columnType) {
    case 1: // TINYINT
    case 2: // SMALLINT
      return 21;
    case 3: // INT
    case 9: // MEDIUMINT
      return 23;
    case 8: // BIGINT
      return 20;
    case 15: // VARCHAR
    case 253: // VAR_STRING
    case 254: // STRING (CHAR, ENUM, SET)
      return binary ? 17 : 1043;
    case 252: // BLOB / TEXT
      return binary ? 17 : 25;
    default:
      return (
        OTHER_TYPE + (Number.isInteger(columnType) ? Number(columnType) : 0)
      );
  }
}

/** information_schema DATA_TYPE to the same ids as mysqlFieldTypeId. */
export function mysqlDataTypeId(dataType: unknown): number | undefined {
  switch (String(dataType).toLowerCase()) {
    case "tinyint":
    case "smallint":
      return 21;
    case "mediumint":
    case "int":
      return 23;
    case "bigint":
      return 20;
    case "char":
    case "varchar":
    case "enum":
    case "set":
      return 1043;
    case "tinytext":
    case "text":
    case "mediumtext":
    case "longtext":
      return 25;
    default:
      return undefined;
  }
}

export interface MysqlResultField {
  name: string;
  db?: string;
  orgTable?: string;
  orgName?: string;
  columnType?: number;
  characterSet?: number;
}

type Query = (
  sql: string,
  values: unknown[],
) => Promise<Record<string, unknown>[]>;

const tuple = (size: number) => `(${new Array(size).fill("?").join(",")})`;

/**
 * Result columns with their table origin. A column without one (an
 * expression, UNION, or a value computed in a derived table) has no
 * schema/table/column and is treated as unknown. Through a derived table or
 * CTE MySQL reports the inner table alias instead of the table; when that
 * name is not a table of the database the column is unknown too (the guard
 * already refuses protected columns inside subqueries).
 */
export async function resolveMysqlColumnOrigins(
  fields: MysqlResultField[],
  query: Query,
): Promise<QueryField[]> {
  if (fields.length > 200) throw new Error("PII_RESULT_LIMIT");
  const relations = new Map<string, [string, string]>();
  for (const field of fields) {
    if (!field || typeof field.name !== "string")
      throw new Error("PII_ORIGIN_UNAVAILABLE");
    if (field.db && field.orgTable && field.orgName)
      relations.set(JSON.stringify([field.db, field.orgTable]), [
        field.db,
        field.orgTable,
      ]);
  }
  const kinds = new Map<string, string>();
  if (relations.size) {
    const rows = await query(
      `SELECT TABLE_SCHEMA AS s, TABLE_NAME AS t, TABLE_TYPE AS k FROM information_schema.TABLES WHERE (TABLE_SCHEMA, TABLE_NAME) IN (${[
        ...relations.values(),
      ]
        .map(() => tuple(2))
        .join(",")}) LIMIT 1000`,
      [...relations.values()].flat(),
    );
    for (const row of rows)
      kinds.set(
        JSON.stringify([String(row.s), String(row.t)]),
        row.k === "BASE TABLE" ? "r" : "v",
      );
  }
  return fields.map((field) => {
    const dataTypeId = mysqlFieldTypeId(field.columnType, field.characterSet);
    if (!field.db || !field.orgTable || !field.orgName)
      return { name: field.name, dataTypeID: dataTypeId };
    const relationKind = kinds.get(JSON.stringify([field.db, field.orgTable]));
    if (!relationKind) return { name: field.name, dataTypeID: dataTypeId };
    return {
      name: field.name,
      dataTypeID: dataTypeId,
      declaredTypeId: dataTypeId,
      schema: field.db,
      table: field.orgTable,
      column: field.orgName,
      relationKind,
    };
  });
}

/**
 * Before a token's raw value is bound into a query, prove that one of its
 * origins is still a base-table column of the same type that this database
 * user can SELECT. Every group must have such an origin.
 */
export async function verifyMysqlTokenOrigins(
  groups: TokenOrigin[][],
  query: Query,
): Promise<void> {
  if (
    !Array.isArray(groups) ||
    groups.length > 128 ||
    groups.some(
      (group) => !Array.isArray(group) || !group.length || group.length > 8,
    )
  )
    throw new Error("TOKEN_UNAVAILABLE");
  if (!groups.length) return;
  const candidates = groups
    .flat()
    .filter(
      (origin) =>
        origin.relationKind === "r" &&
        typeof origin.schema === "string" &&
        typeof origin.table === "string" &&
        typeof origin.column === "string" &&
        Number.isInteger(origin.dataTypeId) &&
        origin.declaredTypeId === origin.dataTypeId,
    );
  const rows = candidates.length
    ? await query(
        `SELECT c.TABLE_SCHEMA AS s, c.TABLE_NAME AS t, c.COLUMN_NAME AS c, c.DATA_TYPE AS d FROM information_schema.COLUMNS c JOIN information_schema.TABLES r ON r.TABLE_SCHEMA = c.TABLE_SCHEMA AND r.TABLE_NAME = c.TABLE_NAME WHERE r.TABLE_TYPE = 'BASE TABLE' AND FIND_IN_SET('select', c.PRIVILEGES) > 0 AND (c.TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME) IN (${candidates
          .map(() => tuple(3))
          .join(",")}) LIMIT 5000`,
        candidates.flatMap((origin) => [
          origin.schema,
          origin.table,
          origin.column,
        ]),
      )
    : [];
  const live = new Set(
    rows.map((row) =>
      JSON.stringify([
        String(row.s),
        String(row.t),
        String(row.c).toLowerCase(),
        mysqlDataTypeId(row.d),
      ]),
    ),
  );
  const proven = (origin: TokenOrigin) =>
    candidates.includes(origin) &&
    live.has(
      JSON.stringify([
        origin.schema,
        origin.table,
        origin.column!.toLowerCase(),
        origin.dataTypeId,
      ]),
    );
  if (!groups.every((group) => group.some(proven)))
    throw new Error("TOKEN_UNAVAILABLE");
}

/**
 * Session SQL mode for analyzed queries: without ANSI_QUOTES and
 * NO_BACKSLASH_ESCAPES, MySQL reads quotes and backslashes the way the
 * analysis parser does.
 */
export const MYSQL_ANALYZED_SQL_MODE = `SET SESSION sql_mode = (SELECT TRIM(BOTH ',' FROM REPLACE(REPLACE(REPLACE(CONCAT(',', @@SESSION.sql_mode, ','), ',ANSI_QUOTES,', ','), ',NO_BACKSLASH_ESCAPES,', ','), ',ANSI,', ',')))`;
