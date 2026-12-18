// Runs against a real MySQL when MYSQL_TEST_URL (read-only user) and
// MYSQL_TEST_RW_URL (may update shop.products) are set.
const test = require('node:test');
const assert = require('node:assert');
const { MysqlDatabaseService } = require('../dist/services/mysql-database.service.js');
const { databaseDialect } = require('../dist/services/local-database.js');

const ro = process.env.MYSQL_TEST_URL;
const rw = process.env.MYSQL_TEST_RW_URL;
const skip = !ro && 'MYSQL_TEST_URL not set';

test('detects the engine from the --db URL', () => {
  assert.equal(databaseDialect('mysql://u:p@h:3306/db'), 'mysql');
  assert.equal(databaseDialect('postgresql://u:p@h/db'), 'postgresql');
  assert.throws(() => databaseDialect('sqlite:///tmp/x'));
  assert.throws(() => new MysqlDatabaseService('mysql://u:p@h:3306/'), /database name/);
});

const run = (svc, sql, extra = {}) =>
  svc.executeQuery({ queryId: String(Math.random()), sql, params: [], timeoutMs: 20000, maxRows: 5, ...extra });

test('runs read queries with parameters, caps rows and keeps duplicate names', { skip }, async () => {
  const db = new MysqlDatabaseService(ro);
  try {
    const params = await run(db, 'select count(*) n from orders where status = ? and total_cents > ?', { params: ['paid', 1000] });
    assert.equal(params.success, true);
    assert.deepEqual(params.fields, [{ name: 'n' }]);
    const capped = await run(db, 'select id from orders', { maxRows: 3 });
    assert.equal(capped.rows.length, 3);
    assert.equal(capped.truncated, true);
    const dup = await run(db, 'select o.id, c.id from orders o join customers c on c.id = o.customer_id limit 2');
    assert.deepEqual(dup.fields.map((f) => f.name), ['id', 'id']);
    const write = await run(db, 'update products set stock = stock where id = 1');
    assert.equal(write.success, false);
    const slow = await run(db, 'select sleep(5)', { timeoutMs: 1000 });
    assert.equal(slow.success, false);
    const prov = await run(db, 'select c.email, upper(c.email) u from customers c limit 1', { includeProvenance: true });
    assert.equal(prov.provenanceV1, true);
    assert.deepEqual(prov.fields[0], { name: 'email', dataTypeID: 1043, declaredTypeId: 1043, schema: 'shop', table: 'customers', column: 'email', relationKind: 'r' });
    assert.deepEqual(prov.fields[1], { name: 'u', dataTypeID: 1043 });
    const unauthorized = await run(db, 'select 1', { includeProvenance: true, originGroups: [] });
    assert.equal(unauthorized.success, false);
  } finally {
    await db.closeAll();
  }
});

test('extracts tables, keys and privileges of the URL database', { skip }, async () => {
  const db = new MysqlDatabaseService(ro);
  try {
    const result = await db.extractSchema({ requestId: 's' });
    assert.equal(result.success, true);
    assert.equal(result.schema.dialect, 'mysql');
    const orders = result.schema.tables.find((t) => t.name === 'orders');
    assert.deepEqual(orders.primaryKey, ['id']);
    assert.equal(orders.foreignKeys.length, 1);
    assert.equal(orders.privileges.select, true);
    assert.equal(orders.privileges.update, false);
  } finally {
    await db.closeAll();
  }
});

test('commits writes only when the request allows them', { skip: !rw && 'MYSQL_TEST_RW_URL not set' }, async () => {
  const db = new MysqlDatabaseService(rw);
  try {
    const blocked = await run(db, 'update products set stock = stock where id = 1');
    assert.equal(blocked.success, false);
    const write = await run(db, 'update products set stock = stock where id = 1', { readOnly: false });
    assert.equal(write.success, true);
    const ceiling = new MysqlDatabaseService(rw, true);
    const capped = await run(ceiling, 'update products set stock = stock where id = 1', { readOnly: false });
    assert.equal(capped.success, false);
    await ceiling.closeAll();
  } finally {
    await db.closeAll();
  }
});
