/**
 * Agent configuration loaded at startup. Database creds live in `databaseUrl`
 * and never leave this process — server only ever sends a connectionId.
 */
export interface AgentConfig {
  apiKey: string | null;
  agentToken: string | null;
  connectionId: string;
  databaseUrl: string; // postgresql://... or mysql://... — local-only credential
  cloudUrl: string;
  agentName: string;
  heartbeatInterval: number;
  logLevel: "debug" | "info" | "warn" | "error";
  port: number;
  readOnlyCeiling: boolean;
}

/**
 * Cloud → agent: execute a query against the local pg.
 * The agent already has the database configuration locally.
 */
export interface QueryRequest {
  authorizationId?: string;
  originGroups?: import("../services/token-origin-proof").TokenOrigin[][];
  queryId: string;
  sql: string;
  params: unknown[];
  timeoutMs: number;
  readOnly?: boolean;
  maxRows?: number;
  includeProvenance?: boolean;
  executionContext?: "postgres-health";
  issuedAt?: number;
  deadlineAt?: number;
}

export interface QueryField {
  name: string;
  dataTypeID?: number;
  tableID?: number;
  columnID?: number;
  declaredTypeId?: number;
  schema?: string;
  table?: string;
  column?: string;
  relationKind?: string;
}

export interface QueryResult {
  queryId: string;
  success: boolean;
  rows?: unknown[];
  fields?: QueryField[];
  provenanceV1?: true;
  rowCount?: number;
  truncated?: boolean;
  error?: string;
  duration: number;
  terminalState?:
    "completed" | "cancelled" | "failed" | "busy" | "uncertain" | "committed";
}

export interface SchemaRequest {
  requestId: string;
}

export interface SchemaResult {
  requestId: string;
  success: boolean;
  schema?: SchemaData;
  error?: string;
  duration: number;
}

export interface SchemaData {
  dialect?: "postgresql" | "mysql";
  tables: TableSchema[];
  extractedAt: string;
}

export interface TableSchema {
  name: string;
  schema: string;
  columns: ColumnSchema[];
  privileges?: {
    select: boolean;
    insert: boolean;
    update: boolean;
    delete: boolean;
  };
  primaryKey?: string[];
  foreignKeys?: ForeignKeySchema[];
  indexes?: IndexSchema[];
}

export interface ColumnSchema {
  name: string;
  type: string;
  nullable: boolean;
  default?: string;
  comment?: string;
}

export interface ForeignKeySchema {
  name: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
}

export interface IndexSchema {
  name: string;
  columns: string[];
  unique: boolean;
}

export interface HealthCheckRequest {
  requestId: string;
}

export interface HealthCheckResult {
  requestId: string;
  success: boolean;
  latency?: number;
  error?: string;
}

export interface HeartbeatData {
  capabilities?: {
    readOnlyRequestV1: boolean;
    dialect: "postgresql" | "mysql";
    queryProvenanceV1: boolean;
    tokenOriginProofV1: boolean;
    healthExecutionV1: boolean;
    healthActiveQueryId: string | null;
    clockAt: number;
    targetFingerprint: string;
  };
  version: string;
  metadata: {
    hostname: string;
    platform: string;
    nodeVersion: string;
    uptime: number;
  };
}
