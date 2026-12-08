export interface TokenOrigin {
  tableId?: number;
  columnId?: number;
  dataTypeId?: number;
  declaredTypeId?: number;
  schema?: string;
  table?: string;
  column?: string;
  relationKind?: string;
}

const verifyOriginsSql = `
  SELECT DISTINCT candidate."groupId"
  FROM pg_catalog.jsonb_to_recordset($1::pg_catalog.jsonb)
    AS candidate("groupId" pg_catalog.int4, "tableId" pg_catalog.oid, "columnId" pg_catalog.int2, "dataTypeId" pg_catalog.oid,
                 "declaredTypeId" pg_catalog.oid, schema pg_catalog.text, "table" pg_catalog.text, "column" pg_catalog.text, "relationKind" pg_catalog.text)
  JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) candidate."tableId"
  JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid OPERATOR(pg_catalog.=) c.oid
    AND a.attnum OPERATOR(pg_catalog.=) candidate."columnId"
  WHERE NOT a.attisdropped AND a.attnum OPERATOR(pg_catalog.>) 0::pg_catalog.int2
    AND (c.relkind OPERATOR(pg_catalog.=) 'r'::pg_catalog."char" OR c.relkind OPERATOR(pg_catalog.=) 'p'::pg_catalog."char")
    AND c.relkind::pg_catalog.text OPERATOR(pg_catalog.=) candidate."relationKind"
    AND a.atttypid OPERATOR(pg_catalog.=) candidate."dataTypeId"
    AND a.atttypid OPERATOR(pg_catalog.=) candidate."declaredTypeId"
    AND n.nspname::pg_catalog.text OPERATOR(pg_catalog.=) candidate.schema
    AND c.relname::pg_catalog.text OPERATOR(pg_catalog.=) candidate."table"
    AND a.attname::pg_catalog.text OPERATOR(pg_catalog.=) candidate."column"
    AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
    AND pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT')
`;

export async function verifyTokenOrigins(
  groups: TokenOrigin[][],
  query: (
    sql: string,
    values: unknown[],
  ) => Promise<{ rows: { groupId: number }[] }>,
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
  const candidates = groups.flatMap((origins, groupId) =>
    origins.map(
      ({
        tableId,
        columnId,
        dataTypeId,
        declaredTypeId,
        schema,
        table,
        column,
        relationKind,
      }) => ({
        groupId,
        tableId,
        columnId,
        dataTypeId,
        declaredTypeId,
        schema,
        table,
        column,
        relationKind,
      }),
    ),
  );
  const { rows } = await query(verifyOriginsSql, [JSON.stringify(candidates)]);
  const authorized = new Set(rows.map((row) => row.groupId));
  if (!groups.every((_, index) => authorized.has(index)))
    throw new Error("TOKEN_UNAVAILABLE");
}
