const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { Client } = require('pg');
const { AgentService } = require('../dist/services/agent.service');
const { DatabaseService } = require('../dist/services/database.service');

function request(sql, options = {}) {
  return {
    queryId: 'provenance-case',
    sql,
    params: [],
    timeoutMs: 30000,
    readOnly: true,
    includeProvenance: true,
    ...options,
  };
}

function pgField(name, dataTypeID, tableID, columnID) {
  return { name, dataTypeID, tableID, columnID, format: 'text' };
}

function isCommit(statement) {
  return statement === 'COMMIT' || statement.text === 'COMMIT';
}

function databaseFixture({
  fields,
  rows = [],
  catalogRows,
  error,
  commitError,
  afterRows,
}) {
  const calls = [];
  const database = new DatabaseService('postgres://localhost/fixture', false);
  database.pool = {
    connect: async () => ({
      query: async (statement, values) => {
        calls.push({ statement, values });
        if (isCommit(statement)) {
          if (commitError) throw commitError;
        } else if (typeof statement !== 'string') {
          process.nextTick(() => {
            if (error) {
              statement.emit('error', error);
              return;
            }
            statement.handleRowDescription({ fields });
            for (const row of rows) statement.handleDataRow({ fields: row });
            afterRows?.();
            statement.handleCommandComplete({ text: `SELECT ${rows.length}` });
            statement.handleReadyForQuery();
          });
        } else if (statement.includes('pg_catalog.pg_attribute')) {
          return { rows: catalogRows };
        }
      },
      release: () => {},
    }),
  };
  return { database, calls };
}

const contact = {
  tableID: 1234,
  columnID: 2,
  dataTypeID: 25,
  declaredTypeId: 25,
  schema: 'private',
  table: 'people',
  column: 'contact',
  relationKind: 'r',
};

test('advertises provenance alongside existing handshake and heartbeat capabilities', async () => {
  const agent = new AgentService(
    {
      cloudUrl: 'http://127.0.0.1:1',
      databaseUrl: 'postgres://localhost/fixture',
    },
    { closeAll: async () => {} },
  );
  const fakeSocket = new EventEmitter();
  fakeSocket.connected = true;
  fakeSocket.disconnect = () => {};
  let heartbeat;
  fakeSocket.on('heartbeat', (data) => {
    heartbeat = data;
  });
  try {
    agent.start();
    assert.equal(agent.socket.auth.capabilities.queryProvenanceV1, true);
    assert.equal(agent.socket.auth.capabilities.healthExecutionV1, true);
    agent.socket.disconnect();
    agent.socket = fakeSocket;
    agent.sendHeartbeat();
    assert.equal(heartbeat.capabilities.queryProvenanceV1, true);
    assert.equal(heartbeat.capabilities.tokenOriginProofV1, true);
    assert.equal(heartbeat.capabilities.healthExecutionV1, true);
  } finally {
    await agent.stop();
  }
});

test('preserves duplicate aliases, parameter positions and original column identities in one catalog lookup', async () => {
  const sql =
    'SELECT contact AS duplicate, contact AS duplicate, $1::text AS duplicate FROM private.people';
  const { database, calls } = databaseFixture({
    fields: [
      pgField('duplicate', 25, 1234, 2),
      pgField('duplicate', 25, 1234, 2),
      pgField('duplicate', 25, 0, 0),
    ],
    rows: [
      ['synthetic', 'synthetic', 'bound'],
      ['second', 'second', 'bound'],
    ],
    catalogRows: [contact],
  });
  const result = await database.executeQuery(
    request(sql, { params: ['bound'], maxRows: 1 }),
  );
  assert.equal(result.success, true, result.error);
  assert.equal(result.provenanceV1, true);
  assert.deepEqual(result.rows, [['synthetic', 'synthetic', 'bound']]);
  assert.deepEqual(result.fields, [
    { name: 'duplicate', ...contact },
    { name: 'duplicate', ...contact },
    { name: 'duplicate', dataTypeID: 25, tableID: 0, columnID: 0 },
  ]);
  assert.equal(result.truncated, true);
  const submitted = calls.find(
    ({ statement }) => typeof statement !== 'string',
  ).statement;
  assert.match(submitted.text, /\$1::text/);
  assert.deepEqual(submitted.values, ['bound']);
  const catalogs = calls.filter(
    ({ statement }) =>
      typeof statement === 'string' &&
      statement.includes('pg_catalog.pg_attribute'),
  );
  assert.equal(catalogs.length, 1);
  assert.deepEqual(catalogs[0].values, [[1234], [2]]);
  assert.ok(
    calls.indexOf(catalogs[0]) <
      calls.findIndex(({ statement }) => isCommit(statement)),
  );
});

test('keeps legacy object rows and performs no catalog read without the option', async () => {
  const { database, calls } = databaseFixture({
    fields: [pgField('alias', 25, 1234, 2)],
    rows: [['synthetic']],
  });
  const result = await database.executeQuery(
    request('SELECT contact AS alias FROM private.people', {
      includeProvenance: false,
    }),
  );
  assert.equal(result.success, true, result.error);
  assert.equal(result.provenanceV1, undefined);
  assert.deepEqual(result.rows, [{ alias: 'synthetic' }]);
  assert.deepEqual(result.fields, [{ name: 'alias' }]);
  assert.equal(
    calls.some(
      ({ statement }) =>
        typeof statement === 'string' &&
        statement.includes('pg_catalog.pg_attribute'),
    ),
    false,
  );
});

test('counts provenance metadata against the response byte cap', async () => {
  const fields = Array.from({ length: 900 }, () =>
    pgField('a'.repeat(63), 25, 1234, 2),
  );
  const row = ['x'.repeat(130_000), ...Array.from({ length: 899 }, () => null)];
  const { database } = databaseFixture({
    fields,
    rows: [row, row],
    catalogRows: [
      {
        ...contact,
        schema: 's'.repeat(63),
        table: 't'.repeat(63),
        column: 'c'.repeat(63),
      },
    ],
  });
  const result = await database.executeQuery(
    request('SELECT contact FROM private.people'),
  );
  assert.equal(result.success, true, result.error);
  assert.equal(result.fields.length, 900);
  assert.equal(result.rows.length, 1);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 512 * 1024);
});

test('rejects a writable result that fits the row and fields budget but overruns the success response budget', async () => {
  const fieldBytes = Buffer.byteLength(
    JSON.stringify([{ name: 'alias', ...contact }]),
  );
  const row = ['x'.repeat(512 * 1024 - fieldBytes - 6)];
  const { database, calls } = databaseFixture({
    fields: [pgField('alias', 25, 1234, 2)],
    rows: [row],
    catalogRows: [contact],
  });
  const result = await database.executeQuery(
    request(
      'UPDATE private.people SET contact = $1 RETURNING contact AS alias',
      {
        params: ['synthetic'],
        readOnly: false,
      },
    ),
  );
  assert.equal(result.success, false);
  assert.equal(result.rows, undefined);
  assert.equal(
    calls.some(({ statement }) => isCommit(statement)),
    false,
  );
  assert.equal(calls.at(-1).statement, 'ROLLBACK');
});

test('fails closed and rolls back writable queries when their origin metadata is invalid', async () => {
  for (const [field, catalogRows] of [
    [pgField('alias', 25, 1234, 2), []],
    [pgField('alias', 25, 1234, 0), []],
    [pgField('alias', 25, 1234, 2), [{ ...contact, columnID: 3 }]],
    [pgField('alias', 25, 1234, 2), [{ ...contact, dataTypeID: 23 }]],
  ]) {
    const { database, calls } = databaseFixture({
      fields: [field],
      rows: [['secret-marker']],
      catalogRows,
    });
    const result = await database.executeQuery(
      request(
        'UPDATE private.people SET contact = $1 RETURNING contact AS alias',
        {
          params: ['secret-marker'],
          readOnly: false,
        },
      ),
    );
    assert.equal(result.success, false);
    assert.equal(result.rows, undefined);
    assert.equal(JSON.stringify(result).includes('secret-marker'), false);
    assert.equal(
      calls.some(({ statement }) => isCommit(statement)),
      false,
    );
    assert.equal(calls.at(-1).statement, 'ROLLBACK');
  }
});

test('uses the same deadline for SQL and provenance lookup', async (context) => {
  const start = Date.now();
  const clock = context.mock.method(Date, 'now', () => start);
  const { database, calls } = databaseFixture({
    fields: [pgField('alias', 25, 1234, 2)],
    rows: [['synthetic']],
    catalogRows: [contact],
    afterRows: () => clock.mock.mockImplementation(() => start + 900),
  });
  const result = await database.executeQuery(
    request('SELECT contact AS alias FROM private.people', { timeoutMs: 1000 }),
  );
  assert.equal(result.success, true, result.error);
  assert.equal(calls.at(-2).statement, 'SET LOCAL statement_timeout = 100');
  assert.deepEqual(calls.at(-1).statement, {
    text: 'COMMIT',
    query_timeout: 100,
  });
});

test('redacts protected query errors and preserves unknown write outcomes', async () => {
  const { database } = databaseFixture({
    error: new Error('secret-marker'),
  });
  const result = await database.executeQuery(
    request('SELECT $1::int', { params: ['secret-marker'] }),
  );
  assert.equal(result.success, false);
  assert.equal(JSON.stringify(result).includes('secret-marker'), false);

  const write = databaseFixture({
    fields: [],
    commitError: new Error('secret-marker'),
  });
  const uncertain = await write.database.executeQuery(
    request('UPDATE private.people SET contact = $1', {
      params: ['secret-marker'],
      readOnly: false,
    }),
  );
  assert.equal(uncertain.success, false);
  assert.equal(uncertain.terminalState, 'uncertain');
  assert.match(uncertain.error, /Write outcome unknown/);
  assert.equal(JSON.stringify(uncertain).includes('secret-marker'), false);
});

const databaseUrl = process.env.DATAMCP_TEST_DATABASE_URL;
const readerUrl = process.env.DATAMCP_TEST_PROVENANCE_READER_URL;
const deniedUrl = process.env.DATAMCP_TEST_PROVENANCE_DENIED_URL;

test(
  'resolves domain and view origins through a limited role on real PostgreSQL',
  { skip: !readerUrl },
  async () => {
    const database = new DatabaseService(readerUrl, true);
    try {
      const result = await database.executeQuery(
        request(
          `
      SELECT label AS duplicate, id AS duplicate, $1::text AS bound,
             current_setting('transaction_read_only') AS read_only
      FROM provenance_fixture.sample`,
          { params: ['bound'], readOnly: false },
        ),
      );
      assert.equal(result.success, true, result.error);
      assert.equal(result.provenanceV1, true);
      assert.deepEqual(result.rows, [['synthetic', 1, 'bound', 'on']]);
      assert.deepEqual(
        result.fields.map(
          ({
            name,
            dataTypeID,
            columnID,
            schema,
            table,
            column,
            relationKind,
          }) => [
            name,
            dataTypeID,
            columnID,
            schema,
            table,
            column,
            relationKind,
          ],
        ),
        [
          ['duplicate', 25, 2, 'provenance_fixture', 'sample', 'label', 'r'],
          ['duplicate', 23, 1, 'provenance_fixture', 'sample', 'id', 'r'],
          ['bound', 25, 0, undefined, undefined, undefined, undefined],
          ['read_only', 25, 0, undefined, undefined, undefined, undefined],
        ],
      );
      const view = await database.executeQuery(
        request('SELECT label FROM provenance_fixture.sample_view'),
      );
      assert.equal(view.success, true, view.error);
      assert.equal(view.fields[0].table, 'sample_view');
      assert.equal(view.fields[0].relationKind, 'v');
      assert.notEqual(view.fields[0].tableID, result.fields[0].tableID);
      assert.notEqual(result.fields[0].declaredTypeId, 25);
      assert.equal(result.fields[1].declaredTypeId, 23);
      assert.equal(
        view.fields[0].declaredTypeId,
        result.fields[0].declaredTypeId,
      );

      const forbidden = await database.executeQuery(
        request('SELECT secret FROM provenance_fixture.sample'),
      );
      assert.equal(forbidden.success, false);
      assert.doesNotMatch(forbidden.error, /permission denied|sample/);
    } finally {
      await database.closeAll();
    }
  },
);

test(
  'fails closed when PostgreSQL denies the local role access to the catalog',
  { skip: !deniedUrl },
  async () => {
    const database = new DatabaseService(deniedUrl, true);
    try {
      const sql = 'SELECT label FROM provenance_fixture.sample';
      const legacy = await database.executeQuery(
        request(sql, { includeProvenance: false }),
      );
      assert.equal(legacy.success, true, legacy.error);
      const protectedResult = await database.executeQuery(request(sql));
      assert.equal(protectedResult.success, false);
      assert.equal(protectedResult.rows, undefined);
      assert.doesNotMatch(
        protectedResult.error,
        /permission denied|pg_attribute/,
      );
      const expression = await database.executeQuery(
        request('SELECT 1 AS expression'),
      );
      assert.equal(expression.success, true, expression.error);
      assert.deepEqual(expression.fields, [
        { name: 'expression', dataTypeID: 23, tableID: 0, columnID: 0 },
      ]);
      assert.deepEqual(expression.rows, [[1]]);
    } finally {
      await database.closeAll();
    }
  },
);

test(
  'bounds a deferred PostgreSQL commit trigger by the remaining protected deadline',
  { skip: !databaseUrl || process.env.DATAMCP_TEST_WRITE !== '1' },
  async () => {
    const client = new Client({ connectionString: databaseUrl });
    const database = new DatabaseService(databaseUrl);
    const schema = `provenance_deadline_${process.pid}_${Date.now()}`;
    await client.connect();
    try {
      await client.query(`
        CREATE SCHEMA ${schema};
        CREATE TABLE ${schema}.writes (id integer);
        CREATE FUNCTION ${schema}.delay_commit() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_catalog.pg_sleep(0.75); RETURN NEW; END $$;
        CREATE CONSTRAINT TRIGGER deferred_commit AFTER INSERT ON ${schema}.writes
          DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${schema}.delay_commit();
      `);
      const result = await database.executeQuery(
        request(
          `INSERT INTO ${schema}.writes SELECT 1 FROM pg_catalog.pg_sleep(0.75)`,
          {
            timeoutMs: 1200,
            readOnly: false,
          },
        ),
      );
      assert.equal(result.success, false);
      assert.equal(result.terminalState, undefined);
      const persisted = await client.query(`SELECT id FROM ${schema}.writes`);
      assert.deepEqual(persisted.rows, []);

      const permitted = await database.executeQuery(
        request(`INSERT INTO ${schema}.writes VALUES (2)`, { readOnly: false }),
      );
      assert.equal(permitted.success, true, permitted.error);
      const committed = await client.query(`SELECT id FROM ${schema}.writes`);
      assert.deepEqual(committed.rows, [{ id: 2 }]);
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
      await database.closeAll();
    }
  },
);

test('waits for fresh authorization after checkout before executing protected SQL', async () => {
  const { database, calls } = databaseFixture({ fields: [], rows: [], catalogRows: [] });
  const result = await database.executeQuery(
    request('SELECT 1', { originGroups: [], authorizationId: 'fixture' }),
    async () => false,
  );
  assert.equal(result.success, false);
  assert.ok(calls.some(({statement}) => typeof statement === 'string' && statement.startsWith('BEGIN')));
  assert.ok(calls.some(({statement}) => statement === 'ROLLBACK'));
  assert.ok(!calls.some(({statement}) => typeof statement !== 'string'));
});
