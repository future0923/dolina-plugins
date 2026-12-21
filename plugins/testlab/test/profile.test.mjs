import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {endpoint} from '../packages/plugin/dist/location.mjs';
import {openTeam} from '../packages/plugin/dist/team.mjs';
import {bindTeam} from './team-helper.mjs';

test('one project has independent grants, local data and sockets in different desktop profiles', t => {
  const env = {...process.env};
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'profile-test-')));
  t.after(() => {
    for (const name of ['DOLINA_DATA_DIR','TESTLAB_DATA_DIR','HOME']) {
      if (name in env) process.env[name] = env[name];
      else delete process.env[name];
    }
    rmSync(project,{recursive:true,force:true});
  });
  delete process.env.TESTLAB_DATA_DIR;
  delete process.env.DOLINA_DATA_DIR;
  process.env.HOME = project;
  const defaultDir = join(project, 'Library', 'Application Support', 'Dolina', 'testlab');
  assert.equal(dirname(endpoint(project).dir), defaultDir);
  process.env.DOLINA_DATA_DIR = join(project,'profile A');
  const a = endpoint(project);
  assert.equal(dirname(a.dir), join(project,'profile A','testlab'));
  bindTeam(a,{project:'test',actor:'editor'});
  process.env.DOLINA_DATA_DIR = join(project,'profile B');
  const b = endpoint(project);
  assert.notEqual(a.socketPath,b.socketPath);
  assert.equal(openTeam(b),null);
  process.env.TESTLAB_DATA_DIR = dirname(a.dir);
  assert.deepEqual(endpoint(project),a);
  const team = openTeam(endpoint(project));
  try { assert.equal(team.status().actor,'editor'); } finally { team.close(); }
  assert.deepEqual(endpoint(project, dirname(b.dir)),b);
});
