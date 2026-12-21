import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import mysql from 'mysql2/promise';
import { migrate, store } from './store.mjs';

const config = process.env.TESTLAB_MYSQL_TEST_CONFIG;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function publication(base, name, requestId = randomUUID()) {
  const suite = {
    files: [{path: 'tests/example.spec.ts', content: `// ${name} 🐦\nconst text = "a'b; \\\\c";\n`}],
    flows: [{id: 'check', title: name, projects: ['ios', 'android'], retries: 1}],
  };
  return {requestId, base, digest: digest(suite), suite};
}

function result(runId, revision, label, suiteVersion = null) {
  const report = {
    state: 'passed', startedAt: '2026-01-01T10:20:30.456Z', endedAt: '2026-01-01T10:20:31.002Z',
    suiteVersion, suiteDigest: suiteVersion == null ? null : digest(suiteVersion),
    summary: {passed: 1, failed: 0, skipped: 0},
    cases: [{title: label, checks: [{label: '金额 🐦', expected: '¥10', actual: '¥10'}]}],
  };
  return {runId, revision, digest: digest(report), report};
}

async function competing(calls, conflict) {
  const results = await Promise.allSettled(calls);
  const failures = results.filter(row => row.status === 'rejected');
  assert.deepEqual(failures.map(row => row.reason.message), [conflict]);
  return results.find(row => row.status === 'fulfilled').value;
}

test('MySQL team store', {skip: !config && 'set TESTLAB_MYSQL_TEST_CONFIG for a private loopback instance'}, async t => {
  const {host, port, user, password, database} = JSON.parse(await readFile(config, 'utf8'));
  if (host !== '127.0.0.1' || !Number.isInteger(port) || port < 1024 || port > 65535 || port === 3306) {
    throw Error('Use an isolated local MySQL instance on a non-default port');
  }
  const pool = mysql.createPool({
    host, port, user, password, database,
    charset: 'utf8mb4_bin', connectionLimit: 8, supportBigNumbers: true, bigNumberStrings: true,
  });
  const team = 'qa-' + randomUUID();
  const ctx = {team, project: 'Mobile', actor: 'alice'};
  const peer = {...ctx, actor: 'bob'};
  const otherProject = {...ctx, project: 'mobile'};
  const otherTeam = {...ctx, team: team.toUpperCase()};
  const pages = {...ctx, project: 'pages'};
  const failed = {...ctx, project: 'rollback'};
  const db = store(pool);
  try {
    await migrate(pool);
    await migrate(pool);
    await t.test('concurrent publish, immutable history and idempotency after the head moves', async () => {
      assert.equal(await db.get(ctx), null);
      const first = publication(0, '初版');
      const receipt = {version: 1, digest: first.digest};
      const replay = await Promise.all(Array.from({length: 8}, () => db.publish(ctx, first)));
      assert.deepEqual(replay, Array(8).fill(receipt));
      const second = await competing([
        db.publish(peer, publication(1, '甲')), db.publish(peer, publication(1, '乙')),
      ], 'VERSION_CONFLICT');
      assert.equal(second.version, 2);
      assert.deepEqual(await db.publish(ctx, first), receipt);
      for (const [caller, request] of [
        [peer, first], [ctx, {...first, base: 2}], [ctx, publication(0, '篡改', first.requestId)],
      ]) {
        await assert.rejects(db.publish(caller, request), {message: 'REQUEST_CONFLICT'});
      }
      const listed = await db.history(ctx);
      assert.ok(listed.every(row => !Number.isNaN(Date.parse(row.at))));
      assert.deepEqual(listed.map(({at, ...row}) => row), [{...second, actor: peer.actor}, {...receipt, actor: ctx.actor}]);
      const notes = {...ctx, project: 'notes'};
      await db.publish(notes, {...publication(0, '备注'), note: ' 改了首页 '});
      assert.equal((await db.history(notes))[0].note, '改了首页');
      await assert.rejects(db.publish(notes, {...publication(1, '过长'), note: 'x'.repeat(201)}), {message: 'INVALID_NOTE'});
      assert.equal((await db.get(ctx)).digest, second.digest);
      assert.equal(await db.get(ctx, 3), null);
      const original = await db.get(peer, 1);
      assert.deepEqual(original, {...receipt, suite: first.suite, actor: ctx.actor});
      assert.equal(JSON.stringify(original.suite), JSON.stringify(first.suite));
      for (const other of [otherProject, otherTeam]) {
        assert.equal(await db.get(other), null);
        assert.deepEqual(await db.history(other), []);
        const copy = publication(0, other.team + other.project, first.requestId);
        assert.deepEqual(await db.publish(other, copy), {version: 1, digest: copy.digest});
      }
      assert.deepEqual(await db.get(ctx, 1), original);
    });

    await t.test('concurrent report writes keep a stable cursor and one author', async () => {
      const runId = randomUUID();
      const first = result(runId, 1, '通过');
      const receipt = {runId, revision: 1, digest: first.digest};
      const replay = await Promise.all(Array.from({length: 8}, () => db.saveReport(ctx, first)));
      assert.deepEqual(replay, Array(8).fill(receipt));
      const list = await db.reports(peer);
      assert.equal(list.length, 1);
      const seq = list[0].seq;
      const {state, startedAt, endedAt, summary} = first.report;
      assert.deepEqual(list[0], {seq, runId, revision: 1, suiteVersion: null, state, actor: ctx.actor, startedAt, endedAt, summary});
      const next = await competing([
        db.saveReport(ctx, result(runId, 2, '修订 A', 2)),
        db.saveReport(ctx, result(runId, 2, '修订 B', 2)),
      ], 'REPORT_CONFLICT');
      const current = await db.readReport(peer, runId);
      assert.equal(current.digest, next.digest);
      assert.equal(current.actor, ctx.actor);
      assert.equal(digest(current.report), current.digest);
      assert.deepEqual((await db.reports(ctx))[0], {...list[0], revision: 2, suiteVersion: 2});
      await assert.rejects(db.saveReport(ctx, first), {message: 'REPORT_CONFLICT'});
      await assert.rejects(db.saveReport(peer, current), {message: 'REPORT_CONFLICT'});
      await assert.rejects(db.saveReport(peer, result(runId, 3, '覆盖')), {message: 'REPORT_CONFLICT'});
      for (const other of [otherProject, otherTeam]) {
        assert.equal(await db.readReport(other, runId), null);
        assert.deepEqual(await db.reports(other), []);
        assert.deepEqual(await db.saveReport(other, first), receipt);
      }
      assert.deepEqual(await db.readReport(ctx, runId), current);
    });

    await t.test('an aborted publish rolls back its project head', async () => {
      const broken = store({
        async getConnection() {
          const connection = await pool.getConnection();
          const execute = connection.execute.bind(connection);
          connection.execute = async (sql, values) => {
            if (sql.includes('INSERT INTO testlab_suite_versions')) throw Error('ABORT');
            return execute(sql, values);
          };
          return connection;
        },
      });
      const item = publication(0, '恢复');
      await assert.rejects(broken.publish(failed, item), {message: 'ABORT'});
      assert.equal(await db.get(failed), null);
      assert.equal((await db.publish(failed, item)).version, 1);
    });

    await t.test('exclusive 50-row cursors remain stable after new inserts', async () => {
      const append = n => Promise.all([
        db.publish(pages, publication(n - 1, String(n))),
        db.saveReport(pages, result(randomUUID(), 1, String(n), n)),
      ]);
      for (let n = 1; n <= 51; ++n) await append(n);
      const versions = await db.history(pages);
      const reports = await db.reports(pages);
      const expected = Array.from({length: 50}, (_, i) => 51 - i);
      assert.deepEqual(versions.map(row => row.version), expected);
      assert.deepEqual(reports.map(row => row.suiteVersion), expected);
      await append(52);
      assert.deepEqual((await db.history(pages, versions.at(-1).version)).map(row => row.version), [1]);
      assert.deepEqual((await db.reports(pages, reports.at(-1).seq)).map(row => row.suiteVersion), [1]);
    });
  } finally {
    try {
      for (const table of ['testlab_reports', 'testlab_suite_versions', 'testlab_suite_heads']) {
        await pool.execute(`DELETE FROM ${table} WHERE team_id IN (?, ?)`, [team, otherTeam.team]);
      }
    } finally {
      await pool.end();
    }
  }
});
