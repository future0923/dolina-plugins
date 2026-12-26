import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {stageKitUpgrade} from '../script/upgrade-kit.mjs';

const plugin = realpathSync(process.env.TESTLAB_STAGED_PLUGIN || 'packages/plugin');
const template = join(plugin, 'templates/project');
const load = name => import(pathToFileURL(join(plugin, 'dist', name + '.mjs')));
const {Runs} = await load('runs');
const {authoring} = await load('workflow');
const {lookup} = await load('code-index');
const {readSuite, suiteDigest} = await load('team-files');
const digest = dir => suiteDigest(readSuite(dir, {complete:true}));

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tl-upgrade-')));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const original = join(root, 'original'), project = join(root, 'project'), output = join(root, 'candidate');
  const installed = process.env.TESTLAB_LEGACY_TEMPLATE;
  cpSync(join(installed || template, 'kit'), join(original, 'kit'), {recursive:true});
  writeFileSync(join(original, 'sample.spec.ts'), '// template only');
  if (!installed) {
    const index = join(original, 'kit/index.ts');
    const source = readFileSync(index, 'utf8');
    const legacy = source.replace(/ +const loaded=globals\.__dolinaTestLabLoaded.*\n +if\(loaded\)info.annotations.push.*\n/, '');
    assert.notEqual(legacy, source);
    writeFileSync(index, legacy);
  }
  cpSync(join(original, 'kit'), join(project, 'kit'), {recursive:true});
  const pkg = join(project, 'kit/package.json');
  writeFileSync(pkg, JSON.stringify({...JSON.parse(readFileSync(pkg, 'utf8')), private:true}));
  writeFileSync(join(project, 'kit/units.ts'), 'export const units = 2;');
  mkdirSync(join(project, 'helpers'));
  writeFileSync(join(project, 'helpers/quote.ts'), [
    "import {units} from '../kit/units';",
    "import {existsSync} from 'node:fs';",
    "export function quote(){return units * (existsSync('../defect') ? 12 : 11);}"
  ].join('\n'));
  writeFileSync(join(project, 'playwright.config.ts'), "export default {projects:[{name:'api'}]}");
  writeFileSync(join(project, 'checkout.spec.ts'), [
    "import {test} from '@dolina/testlab';",
    "import {quote} from './helpers/quote';",
    "test('order',async({lab})=>{await lab.check({label:'total', expected:22, actual:quote()});});"
  ].join('\n'));
  const stage = () => stageKitUpgrade(project, original, output, template);
  return {root, original, project, output, stage};
}

test('legacy project upgrades in isolation, preserves the helper and assertion, and rolls back', async t => {
  const {root, project, output, stage} = fixture(t);
  const run = async (dir, state, expected, actual) => {
    const modules = join(dir, 'node_modules');
    if (!existsSync(modules)) {
      mkdirSync(join(modules, '@dolina'), {recursive:true});
      symlinkSync(realpathSync('node_modules/@playwright'), join(modules, '@playwright'), 'junction');
      symlinkSync(join(dir, 'kit'), join(modules, '@dolina/testlab'), 'junction');
    }
    const service = new Runs(dir, join(root, randomUUID()));
    try {
      const {runId} = service.start({requestId:randomUUID(), projects:['api'], environment:'fixture',
        purpose:'regression', requiredChecks:['total']}, undefined, 'owner');
      await service.status({runId, waitFor:'completion', waitMs:25000});
      const report = service.report(runId);
      assert.equal(report.run.state, expected, JSON.stringify(report.errors));
      const attempt = report.cases[0].attempts[0];
      assert.equal(attempt.code.state, state);
      assert.equal(attempt.checks[0].expected, 22);
      assert.equal(attempt.checks[0].actual, actual);
      if (state === 'matched' && expected === 'passed') {
        assert.equal(report.acceptance.fullRegression, true);
        const helper = lookup(service, {helper:'helpers/quote.ts#quote'}).matches[0];
        assert.equal(helper.evidence[0].state, 'passed');
      }
    } finally {
      for (const runId of [...service.waiting.keys(), ...service.active.keys()]) {
        service.cancel(runId);
        await service.status({runId, waitFor:'completion', waitMs:25000});
      }
      service.db.close();
    }
  };
  assert.equal(authoring(project).kit['index.ts'], 'review');
  const source = digest(project);
  await run(project, 'unknown', 'passed', 22);
  const result = stage();
  assert.ok(result.changed.includes('kit/index.ts'));
  assert.deepEqual(result.retained.sort(), ['kit/package.json', 'kit/units.ts']);
  assert.equal(result.sourceDigest, source);
  assert.equal(result.candidateDigest, digest(output));
  assert.equal(authoring(output).kit['index.ts'], 'current');
  assert.equal(existsSync(join(output, 'sample.spec.ts')), false);
  for (const file of ['checkout.spec.ts', 'helpers/quote.ts', 'kit/package.json', 'kit/units.ts'])
    assert.deepEqual(readFileSync(join(output, file)), readFileSync(join(project, file)));
  await run(output, 'matched', 'passed', 22);
  writeFileSync(join(root, 'defect'), '1');
  await run(output, 'matched', 'failed', 24);
  rmSync(join(root, 'defect'));
  assert.equal(digest(project), source);
  await run(project, 'unknown', 'passed', 22);
});

test('kit upgrades reject overlapping edits, deletions, and omitted local files without writing', t => {
  const {project, output, stage} = fixture(t);
  const index = join(project, 'kit/index.ts');
  const old = readFileSync(index);
  writeFileSync(index, '// local extension\n' + old);
  const edited = digest(project);
  assert.throws(stage, /KIT_CONFLICT · kit\/index.ts/);
  assert.equal(digest(project), edited);
  assert.equal(existsSync(output), false);
  writeFileSync(index, old);
  mkdirSync(join(project, 'kit/dist'));
  writeFileSync(join(project, 'kit/dist/local.ts'), 'export const amount=22;');
  assert.throws(stage, /KIT_UNTRACKED/);
  rmSync(join(project, 'kit/dist'), {recursive:true});
  rmSync(join(project, 'kit/device.mjs'));
  assert.throws(stage, /KIT_CONFLICT/);
  assert.equal(existsSync(output), false);
});

test('kit upgrades never overwrite existing output or create output under inputs', t => {
  const {project, original, output, stage} = fixture(t);
  mkdirSync(output);
  writeFileSync(join(output, 'existing'), 'untouched');
  assert.throws(stage, {code:'EEXIST'});
  assert.equal(readFileSync(join(output, 'existing'), 'utf8'), 'untouched');
  for (const input of [original, project, template])
    assert.throws(() => stageKitUpgrade(project, original, join(input, 'nested'), template), /KIT_OUTPUT_INSIDE_INPUT/);
});

test('the CLI can stage the same upgrade again without replacing a candidate', t => {
  const {root, original, output, stage} = fixture(t);
  const result = stage();
  const again = join(root, 'another candidate');
  const stdout = execFileSync(process.execPath, ['script/upgrade-kit.mjs', output, original, again, template], {encoding:'utf8'});
  const replay = JSON.parse(stdout);
  assert.deepEqual(replay.changed, []);
  assert.equal(replay.candidateDigest, result.candidateDigest);
  assert.equal(digest(again), digest(output));
  symlinkSync(output, join(root, 'linked'), 'junction');
  assert.throws(() => stageKitUpgrade(join(root, 'linked'), original, join(root, 'refused'), template), /符号链接/);
  assert.equal(existsSync(join(root, 'refused')), false);
});
