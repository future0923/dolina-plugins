import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {location} from '../packages/plugin/dist/location.mjs';
import {Runs} from '../packages/plugin/dist/runs.mjs';
import {lockLegacy, mutation, writerState} from '../packages/plugin/dist/writer.mjs';

function fixture(t) {
  const project = realpathSync(mkdtempSync(join(tmpdir(),'testlab-headers-')));
  t.after(() => rmSync(project, {recursive:true,force:true}));
  const data = join(project,'data');
  const {dir} = location(project,data);
  mkdirSync(dir,{recursive:true});
  return {project,data,dir};
}

for (const [file,pragma] of [
  ['runs.sqlite','user_version=5'],
  ['runs.sqlite','application_id=52'],
  ['writer.sqlite','user_version=77'],
]) {
  test('refuse unknown '+file+' '+pragma+' before DDL, WAL setup or daemon lock', t => {
    const {project,data,dir} = fixture(t);
    const path = join(dir,file);
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE future(payload); INSERT INTO future VALUES(1); PRAGMA '+pragma);
    db.close();
    const before = readFileSync(path);
    assert.equal(writerState(dir,project).phase,'read_only');
    assert.throws(() => lockLegacy(dir,project),/只能查看/);
    assert.throws(() => new Runs(project,data),/只能查看/);
    assert.deepEqual(readdirSync(dir),[file]);
    assert.deepEqual(readFileSync(path),before);
  });
}

test('unversioned legacy writes work but a new WAL version invalidates prepared writes', t => {
  const {project,data,dir} = fixture(t);
  const lock = lockLegacy(dir,project);
  const {db} = new Runs(project,data);
  try {
    assert.equal(writerState(dir,project).phase,'legacy');
    const save = mutation(db,'background');
    save.run(1);
    db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA user_version=9');
    assert.equal(writerState(dir,project).phase,'read_only');
    assert.throws(() => save.run(0),/只能查看/);
    assert.equal(db.prepare("SELECT value FROM runtime_options WHERE name='background'").get().value,1);
  } finally { db.close(); lock.close(); }
});

test('future sibling project can be listed but not forgotten from another dashboard', t => {
  const {project,data} = fixture(t);
  const other = join(project,'other');
  mkdirSync(other);
  const sibling = new Runs(other,data);
  const service = new Runs(project,data);
  try {
    sibling.db.prepare('INSERT INTO project_info VALUES(1,?,?,?)').run(other,'other','[]');
    sibling.db.prepare('INSERT INTO project_summary VALUES(1,?)').run('{"kind":"sample","source":"test","tests":"."}');
    sibling.db.exec('PRAGMA application_id=11');
    assert.equal(service.remembered().projects[0].root,other);
    assert.throws(() => service.forget(other),/只能查看/);
    assert.equal(sibling.db.prepare('SELECT root FROM project_info').get().root,other);
  } finally { service.db.close(); sibling.db.close(); }
});
