import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {bundledWriter} from '../packages/plugin/dist/writer.mjs';

test('the source service cannot borrow a writer from the environment', t => {
  const old = process.env.TESTLAB_WRITER_BIN;
  t.after(() => {
    if (old===undefined) delete process.env.TESTLAB_WRITER_BIN;
    else process.env.TESTLAB_WRITER_BIN=old;
  });
  process.env.TESTLAB_WRITER_BIN = process.execPath;
  assert.throws(bundledWriter,/服务包/);
});

test('only the declared executable inside the installed package with its original bytes is eligible', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'testlab-pkg-')));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'dist'));
  mkdirSync(join(dir,'bin'));
  for (const name of ['writer.mjs','writes.json'])
    copyFileSync(new URL('../packages/plugin/dist/'+name,import.meta.url),join(dir,'dist',name));
  const {bundledWriter:resolve} = await import(pathToFileURL(join(dir,'dist/writer.mjs')));
  const executable = 'bin/testlab-writer';
  const file = join(dir,executable);
  const manifest = {files:[executable,executable+'.sha256']};
  const save = () => writeFileSync(join(dir,'dolina-plugin.json'),JSON.stringify(manifest));
  const bytes = 'not executed';
  writeFileSync(file,bytes,{mode:0o755});
  writeFileSync(file+'.sha256',createHash('sha256').update(bytes).digest('hex')+'\n');
  save();
  assert.throws(resolve,/服务包/);
  manifest.executables=[executable];
  save();
  assert.equal(resolve(),file);
  chmodSync(file,0o644);
  assert.throws(resolve,/服务包/);
  chmodSync(file,0o755);
  writeFileSync(file,'other bytes');
  assert.throws(resolve,/服务包/);
  rmSync(file);
  const other = join(dir,'other');
  writeFileSync(other,bytes,{mode:0o755});
  symlinkSync(other,file);
  assert.throws(resolve,/服务包/);
});
