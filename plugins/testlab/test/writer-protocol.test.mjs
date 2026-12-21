import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const writer = new URL('../packages/plugin/dist/writer.mjs', import.meta.url);
const writesSha256 = createHash('sha256').update(readFileSync(new URL('./writes.json',writer))).digest('hex');

for (const [reason,override] of [
  ['old protocol',{protocol:1}],
  ['wrong generation',{generation:4}],
  ['different operations',{writesSha256:'0'.repeat(64)}],
  ['missing digest',{writesSha256:undefined}],
]) {
  test('native reader rejects '+reason+' before acknowledging or opening the report database',t => {
    const project = mkdtempSync(join(tmpdir(),'testlab-handshake-'));
    t.after(() => rmSync(project,{recursive:true,force:true}));
    const db = new DatabaseSync(join(project,'writer.sqlite'));
    db.exec('CREATE TABLE writer(id INTEGER PRIMARY KEY, phase TEXT, generation INTEGER, project TEXT)');
    db.prepare('INSERT INTO writer VALUES(1, ?, 3, ?)').run('native',project);
    db.close();
    const child = spawnSync(process.execPath,['--input-type=module','-e',
      'import {NativeDatabase} from '+JSON.stringify(writer.href)+';new NativeDatabase(process.argv[1],process.argv[1])',project],
      {input:JSON.stringify({protocol:2,generation:3,writesSha256,...override})+'\n',encoding:'utf8',timeout:5000});
    assert.ifError(child.error);
    assert.equal(child.status,1);
    assert.match(child.stderr,/不匹配/);
    assert.equal(child.stdout,'');
    assert.deepEqual(readdirSync(project),['writer.sqlite']);
  });
}
