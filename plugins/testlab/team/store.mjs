import { readFile } from 'node:fs/promises';

export async function migrate(pool, suppliedSchema) {
  const schema = suppliedSchema ?? await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  // Keep multipleStatements disabled. Each DDL statement is independently repeatable.
  for (const sql of schema.split(';')) {
    if (sql.trim()) await pool.query(sql);
  }
  // CREATE IF NOT EXISTS alone would silently accept non-transactional tables.
  const [tables] = await pool.query(`
    SELECT ENGINE AS engine, TABLE_COLLATION AS collation_name
      FROM information_schema.tables
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME IN ('testlab_suite_heads', 'testlab_suite_versions', 'testlab_reports')`);
  if (tables.length !== 3 || tables.some(t => t.engine !== 'InnoDB' || t.collation_name !== 'utf8mb4_bin')) {
    throw Error('INCOMPATIBLE_SCHEMA');
  }
}

function scope({ team, project, actor }) {
  if (![team, project, actor].every(id => typeof id === 'string' && /^[^\p{Cc}]{1,64}$/u.test(id))) {
    throw Error('INVALID_CONTEXT');
  }
  return [team, project];
}

function integer(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw Error('INVALID_INTEGER');
  return n;
}

async function transaction(pool, run) {
  const connection = await pool.getConnection();
  let reusable = true;
  try {
    await connection.beginTransaction();
    const result = await run(connection);
    await connection.commit();
    return result;
  } catch (error) {
    try {
      await connection.rollback();
    } catch {
      reusable = false;
      connection.destroy();
    }
    throw error;
  } finally {
    if (reusable) connection.release();
  }
}

function versionInfo(row) {
  return {version: integer(row.version_no), digest: row.digest, actor: row.actor,
    ...(row.created_at !== undefined && {at: new Date(row.created_at).toISOString()}),
    ...(row.note && {note: row.note})};
}

export function store(pool, indexCases) {
  return {
    async publish(ctx, {requestId, base, digest, suite, note}) {
      if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 200)) throw Error('INVALID_NOTE');
      const key = scope(ctx);
      const body = JSON.stringify(suite);
      return transaction(pool, async db => {
        // Acquire the exclusive project lock even on the first concurrent publish.
        await db.execute(`INSERT INTO testlab_suite_heads (team_id, project_id) VALUES (?, ?)
          ON DUPLICATE KEY UPDATE current_version = current_version`, key);
        // A lost response can be replayed long after the head has moved on.
        const [[prior]] = await db.execute(`SELECT version_no, base_version, digest, actor
          FROM testlab_suite_versions WHERE team_id = ? AND project_id = ? AND request_id = ?`,
        [...key, requestId]);
        if (prior) {
          if (prior.actor !== ctx.actor || integer(prior.base_version) !== base || prior.digest !== digest) {
            throw Error('REQUEST_CONFLICT');
          }
          return {version: integer(prior.version_no), digest: prior.digest};
        }
        const version = integer(base + 1);
        const [update] = await db.execute(`UPDATE testlab_suite_heads SET current_version = ?
          WHERE team_id = ? AND project_id = ? AND current_version = ?`, [version, ...key, base]);
        if (update.affectedRows !== 1) throw Error('VERSION_CONFLICT');
        await db.execute(`INSERT INTO testlab_suite_versions
          (team_id, project_id, version_no, base_version, request_id, digest, actor, suite_json, note)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [...key, version, base, requestId, digest, ctx.actor, body, note?.trim() || null]);
        if (indexCases) await indexCases(db, ctx, suite, version);
        return {version, digest};
      });
    },

    async get(ctx, version = 0) {
      const key = scope(ctx);
      const [[row]] = await pool.execute(`SELECT version_no, digest, actor, suite_json
        FROM testlab_suite_versions WHERE team_id = ? AND project_id = ?
        ${version ? 'AND version_no = ?' : ''} ORDER BY version_no DESC LIMIT 1`,
      version ? [...key, version] : key);
      return row ? {...versionInfo(row), suite: JSON.parse(row.suite_json)} : null;
    },

    async history(ctx, before = 0) {
      const key = scope(ctx);
      const [rows] = await pool.execute(`SELECT version_no, digest, actor, created_at, note
        FROM testlab_suite_versions WHERE team_id = ? AND project_id = ?
        ${before ? 'AND version_no < ?' : ''} ORDER BY version_no DESC LIMIT 50`,
      before ? [...key, before] : key);
      return rows.map(versionInfo);
    },

    async saveReport(ctx, {runId, revision, digest, report}) {
      const key = [...scope(ctx), runId];
      if (!Number.isSafeInteger(revision) || revision < 1) throw Error('REPORT_CONFLICT');
      const values = [revision, digest, report.suiteVersion, report.state, report.startedAt,
        report.endedAt, JSON.stringify(report.summary), JSON.stringify(report)];
      return transaction(pool, async db => {
        // An upsert locks this unique run without changing its original listing position.
        await db.execute(`INSERT INTO testlab_reports
          (team_id, project_id, run_id, actor, revision_no, digest, suite_version, run_state,
           started_at, ended_at, summary_json, report_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE seq = seq`,
        [...key, ctx.actor, ...values]);
        const [[saved]] = await db.execute(`SELECT actor, revision_no, digest FROM testlab_reports
          WHERE team_id = ? AND project_id = ? AND run_id = ? FOR UPDATE`, key);
        const current = integer(saved.revision_no);
        if (saved.actor !== ctx.actor || revision < current || (revision === current && saved.digest !== digest)) {
          throw Error('REPORT_CONFLICT');
        }
        if (revision > current) {
          await db.execute(`UPDATE testlab_reports SET revision_no = ?, digest = ?, suite_version = ?,
            run_state = ?, started_at = ?, ended_at = ?, summary_json = ?, report_json = ?
            WHERE team_id = ? AND project_id = ? AND run_id = ?`, [...values, ...key]);
        }
        return {runId, revision, digest};
      });
    },

    async readReport(ctx, runId) {
      const [[row]] = await pool.execute(`SELECT run_id, revision_no, digest, report_json, actor
        FROM testlab_reports WHERE team_id = ? AND project_id = ? AND run_id = ?`,
      [...scope(ctx), runId]);
      return row ? {runId: row.run_id, revision: integer(row.revision_no), digest: row.digest,
        report: JSON.parse(row.report_json), actor: row.actor} : null;
    },

    async reports(ctx, before = 0) {
      const key = scope(ctx);
      const [rows] = await pool.execute(`SELECT seq, run_id, revision_no, suite_version, run_state, actor,
        started_at, ended_at, summary_json FROM testlab_reports WHERE team_id = ? AND project_id = ?
        ${before ? 'AND seq < ?' : ''} ORDER BY seq DESC LIMIT 50`, before ? [...key, before] : key);
      return rows.map(row => ({
        seq: integer(row.seq), runId: row.run_id, revision: integer(row.revision_no),
        suiteVersion: row.suite_version == null ? null : integer(row.suite_version),
        state: row.run_state, actor: row.actor, startedAt: row.started_at, endedAt: row.ended_at,
        summary: JSON.parse(row.summary_json),
      }));
    },
  };
}
