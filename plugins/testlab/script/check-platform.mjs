// Run on the target OS against a trusted, staged native service. No device,
// model, keychain or existing project is needed. Build the suite with rustc
// and npm ci on the same machine as the Node test runner.
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {readFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const [directory,...extra]=process.argv.slice(2);
if(!directory||extra.length)throw Error('Usage: node script/check-platform.mjs <staged-service>');
const staged=realpathSync(directory),cwd=fileURLToPath(new URL('../',import.meta.url));
const env={...process.env,DOLINA_NO_KEYCHAIN:'1',TESTLAB_STAGED_PLUGIN:staged};
// Fixtures also import the local location/team helpers and the account kit.
// A stale staged service must not pass against a different source checkout.
const source=join(cwd,'packages','plugin');
const manifest=root=>JSON.parse(readFileSync(join(root,'dolina-plugin.json'),'utf8'));
const files=new Set(manifest(staged).files);
const bundles=new Map([['dist/code-index.mjs',['index']],['dist/mysql-driver.mjs',[]]]);
for(const file of manifest(source).files){
  if(!file.startsWith('dist/')&&!file.startsWith('templates/project/kit/'))continue;
  assert.ok(files.has(file),'Missing staged file: '+file);
  const expected=bundles.has(file)
    ? execFileSync(process.execPath,['script/bundle-driver.mjs',...bundles.get(file)],{cwd,env,maxBuffer:8*1024*1024,windowsHide:true})
    : readFileSync(join(source,file));
  assert.ok(readFileSync(join(staged,file)).equals(expected),'Stale staged file: '+file);
}
const {bundledBinary}=await import(pathToFileURL(join(staged,'dist/writer.mjs')));
for(const [kind,expected] of [['writer','missing data path'],['capture','missing options']]){
  // No arguments or input. Both binaries must start and reject the missing
  // configuration before they touch a database or bind any network port.
  const result=spawnSync(bundledBinary(kind),[],{cwd,env,input:'',encoding:'utf8',timeout:10000,windowsHide:true});
  assert.ifError(result.error);
  assert.equal(result.status,1,result.stderr);
  assert.ok(result.stderr.includes(expected),result.stderr);
}
console.log(JSON.stringify({platform:process.platform,arch:process.arch,node:process.version,writer:true,capture:true}));
function check(suites,pattern,minimum){
  const args=['--test','--test-reporter=tap','--test-concurrency=2',
    ...(pattern?['--test-name-pattern='+pattern]:[]),...suites.map(name=>'test/'+name+'.test.mjs')];
  const result=spawnSync(process.execPath,args,{cwd,env,encoding:'utf8',timeout:300000,
    stdio:['ignore','pipe','inherit'],windowsHide:true});
  assert.ifError(result.error);
  const report=result.stdout.trim();
  console.log(report);
  assert.equal(result.status,0,'Platform checks failed');
  const passed=Number(/^# pass (\d+)/m.exec(report)?.[1]);
  assert.ok(passed>=minimum,'Missing required platform checks');
  assert.match(report,/^# skipped 0\s*$/m);
}
check(['profile','relay-installation','paired-service','write-socket','trip-crash','identity-kit'],null,26);
check(['run-targets','device-guard'],'managed five-round|third round|service-marked driver',5);
