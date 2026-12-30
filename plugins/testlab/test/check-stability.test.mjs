import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {accountFile} from '../packages/plugin/dist/http.mjs';
import {location} from '../packages/plugin/dist/location.mjs';

const script=fileURLToPath(new URL('../script/check-stability.mjs',import.meta.url));

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'tl-stability-check-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const project=join(root,'private-project'),tests=join(project,'testlab'),data=join(root,'data');
  mkdirSync(tests,{recursive:true});
  const service=location(project,data);
  const names=['aliasFirst','aliasSecond','aliasThird'];
  const plan={project,flowId:'privateFlow',environment:'privateEnv',androidDevice:'privateDevice',
    appId:'org.private.app',accountSequence:names};
  const flow={id:plan.flowId,title:'privateTitle',projects:['android'],
    requiredChecks:['add','open','remove'],requiredChecksByProject:{android:['enable','check','disable']}};
  const entry={baseURL:'https://fixture.invalid/',mobileTarget:{device:plan.androidDevice,
    appId:plan.appId,testOnly:true,version:'1.2',build:'42',channel:'testChannel',localOnly:true},
    profiles:Object.fromEntries(names.map(alias=>[alias,{accountTag:randomBytes(8).toString('hex'),
      platform:'android',mobileLogin:{user:randomUUID(),code:randomUUID(),consent:true}}]))};
  const save=()=>{
    mkdirSync(service.dir,{recursive:true,mode:0o700});
    writeFileSync(accountFile(service),JSON.stringify({[plan.environment]:entry}),{mode:0o600});
  };
  const manifest=value=>writeFileSync(join(tests,'testlab.environments.json'),JSON.stringify(value));
  const declare=overrides=>writeFileSync(join(tests,'testlab.flows.json'),JSON.stringify([{...flow,...overrides}]));
  const inert='throw Error("mustNeverExecute");';
  writeFileSync(join(tests,'playwright.config.ts'),inert);
  writeFileSync(join(tests,'item.spec.ts'),inert);
  manifest({});
  declare({});
  const snapshot=()=>readdirSync(root,{recursive:true,withFileTypes:true}).map(f=>{
    const path=join(f.parentPath,f.name);
    return [path,f.isFile()?readFileSync(path,'utf8'):null];
  });
  const check=(status,input=plan)=>{
    const before=snapshot();
    // Deny file writes and spawning device tools. On Windows the existing
    // privatePath check also needs a child process for the local ACL query.
    const permissions=['--permission','--allow-fs-read=*'];
    if(process.platform==='win32')permissions.push('--allow-child-process');
    const result=spawnSync(process.execPath,['--no-warnings',...permissions,script],{cwd:root,
      env:{...process.env,TESTLAB_DATA_DIR:data,DOLINA_DATA_DIR:root,DOLINA_NO_KEYCHAIN:'1'},
      encoding:'utf8',input:typeof input==='string'?input:JSON.stringify(input),windowsHide:true,timeout:10000});
    assert.deepEqual(snapshot(),before);
    assert.equal(result.stderr,'');
    assert.equal(result.status,{pending:0,blocked:1,invalid:2}[status],result.stdout);
    const output=JSON.parse(result.stdout);
    assert.equal(output.status,status);
    assert.equal(output.gaps.length===0,status==='pending');
    assert.equal(output.pending.length>0,status!=='invalid');
    for(const value of [root,'private','fixture.invalid','mustNeverExecute',...names,
      ...Object.values(entry.profiles).flatMap(p=>[p.accountTag,p.mobileLogin.user,p.mobileLogin.code])])
      assert.equal(result.stdout.includes(value),false);
    return output.gaps.join(' ');
  };
  return {check,save,manifest,declare,plan,entry,tests,service};
}

test('offline check never creates a profile or grants a batch, including mobile-only projects',t=>{
  const {check,save,manifest,entry}=fixture(t);
  assert.match(check('blocked'),/私有账号文件/);
  save();
  check('pending');
  entry.mobileTarget.localOnly=false;
  save();
  check('blocked');
  manifest({privateEnv:{baseURL:entry.baseURL}});
  check('pending');
  manifest({privateEnv:{baseURL:'https://other.invalid'}});
  check('blocked');
  manifest({another:{baseURL:entry.baseURL}});
  assert.match(check('blocked'),/测试环境清单/);
});

test('offline check enforces local account isolation, consent and target without exposing inputs',t=>{
  const {check,save,plan,entry,service}=fixture(t);
  save();
  check('blocked',{...plan,androidDevice:'otherDevice'});
  check('blocked',{...plan,accountSequence:[...plan.accountSequence.slice(1),'aliasThird']});
  entry.profiles.aliasThird.mobileLogin.consent=false;
  save();
  check('blocked');
  entry.profiles.aliasThird.mobileLogin.consent=true;
  entry.profiles.aliasThird.accountTag=entry.profiles.aliasSecond.accountTag;
  save();
  check('blocked');
  writeFileSync(join(service.dir,'mysql.local.json'),JSON.stringify({session:{actor:'private'}}),{mode:0o600});
  assert.match(check('blocked'),/非团队工程/);
});

test('offline check rejects partial, repeated, malformed, missing or impossible mixed workflows',t=>{
  const {check,save,declare,tests}=fixture(t);
  save();
  for(const value of [{projects:['android','ios']},{repeat:2},{retries:1},
    {requiredChecks:['open']},{requiredChecks:['add','enable','remove']},
    {requiredChecksByProject:undefined},{id:'otherFlow'}]){
    declare(value);
    check('blocked');
  }
  declare({});
  writeFileSync(join(tests,'private-unexpected-file.txt'),'private');
  assert.match(check('blocked'),/无法完整读取/);
});

test('offline check does not echo malformed or oversize input or accept credentials in the plan',t=>{
  const {check,plan}=fixture(t);
  for(const input of ['private broken json','private'.repeat(4096),{...plan,password:'private'},
    {...plan,androidDevice:'private/invalid'},null])check('invalid',input);
});
