import type { FieldDef, PoolClient } from 'pg';
import type { QueryField } from '../types';

type CatalogOrigin = Required<Omit<QueryField, 'name'>>;

const ORIGIN_QUERY = `
  WITH RECURSIVE origin_types AS (
    SELECT c.oid AS "tableID", a.attnum AS "columnID", a.atttypid AS "declaredTypeId",
           a.atttypid AS type_oid, n.nspname AS schema, c.relname AS "table",
           a.attname AS "column", c.relkind AS "relationKind"
    FROM ROWS FROM (pg_catalog.unnest($1::pg_catalog.oid[]),
                    pg_catalog.unnest($2::pg_catalog.int2[])) AS requested(table_oid, column_num)
    JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) requested.table_oid
    JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid OPERATOR(pg_catalog.=) c.oid
      AND a.attnum OPERATOR(pg_catalog.=) requested.column_num
    WHERE NOT a.attisdropped
    UNION ALL
    SELECT o."tableID", o."columnID", o."declaredTypeId", t.typbasetype,
           o.schema, o."table", o."column", o."relationKind"
    FROM origin_types o
    JOIN pg_catalog.pg_type t ON t.oid OPERATOR(pg_catalog.=) o.type_oid
    WHERE t.typtype OPERATOR(pg_catalog.=) 'd'::pg_catalog."char"
  )
  SELECT o."tableID", o."columnID", o."declaredTypeId", o.type_oid AS "dataTypeID",
         o.schema, o."table", o."column", o."relationKind"
  FROM origin_types o
  JOIN pg_catalog.pg_type t ON t.oid OPERATOR(pg_catalog.=) o.type_oid
  WHERE t.typtype OPERATOR(pg_catalog.<>) 'd'::pg_catalog."char"
`;

export async function resolveQueryProvenance(
  client: PoolClient,
  fields: FieldDef[],
  remainingTimeout: () => number,
): Promise<QueryField[]> {
  const result = fields.map(({ name, dataTypeID, tableID, columnID }) => ({
    name,
    dataTypeID,
    tableID,
    columnID,
  }));
  const requested = new Map<string, (typeof result)[number]>();
  for (const field of result) {
    const { tableID, columnID, dataTypeID } = field;
    if (
      !Number.isInteger(tableID) ||
      tableID < 0 ||
      !Number.isInteger(columnID) ||
      !Number.isInteger(dataTypeID) ||
      dataTypeID <= 0 ||
      (tableID === 0) !== (columnID === 0)
    ) {
      throw new Error('Invalid query field provenance');
    }
    if (tableID !== 0) requested.set(`${tableID}:${columnID}`, field);
  }
  if (!requested.size) return result;

  const pairs = [...requested.values()];
  await client.query(`SET LOCAL statement_timeout = ${remainingTimeout()}`);
  const { rows } = await client.query<CatalogOrigin>(ORIGIN_QUERY, [
    pairs.map(({ tableID }) => tableID),
    pairs.map(({ columnID }) => columnID),
  ]);
  const origins = new Map(
    rows.map((origin) => [`${origin.tableID}:${origin.columnID}`, origin]),
  );
  if (rows.length !== requested.size || origins.size !== requested.size) {
    throw new Error('Incomplete query field provenance');
  }

  return result.map((field) => {
    if (field.tableID === 0) return field;
    const origin = origins.get(`${field.tableID}:${field.columnID}`);
    if (
      origin?.dataTypeID !== field.dataTypeID ||
      !Number.isInteger(origin.declaredTypeId) ||
      origin.declaredTypeId <= 0 ||
      !origin.schema ||
      !origin.table ||
      !origin.column ||
      !origin.relationKind
    ) {
      throw new Error('Invalid query field provenance');
    }
    return { ...origin, ...field };
  });
}
