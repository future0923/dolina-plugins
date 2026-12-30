import {test} from 'node:test';
import assert from 'node:assert/strict';
import subprocess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {promisify} from 'node:util';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';

// Capture the promisified command before importing the actual service. Never
// invoke the system simulator tools, even on a developer Mac with Xcode.
const dist=resolve(process.env.TESTLAB_STAGED_PLUGIN||'packages/plugin','dist');
const load=name=>import(pathToFileURL(join(dist,name+'.mjs')));
let Runs,fleet,deviceAction,command;
const original=subprocess.execFile;
try {
  subprocess.execFile=Object.assign(()=>assert.fail('unexpected command'),{
    [promisify.custom]:(...args)=>command(...args),
  });
  syncBuiltinESMExports();
  ({Runs}=await load('runs'));
  ({fleet,deviceAction}=await load('fleet'));
} finally {
  subprocess.execFile=original;
  syncBuiltinESMExports();
}

const runtime='com.apple.CoreSimulator.SimRuntime.iOS-18-5';
const type={name:'iPhone 16',identifier:'com.apple.CoreSimulator.SimDeviceType.iPhone-16'};
const installed={identifier:runtime,isAvailable:true,supportedDeviceTypes:[type]};
function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'tl-ios-images-'));
  const service=new Runs(root,join(root,'storage'));
  t.after(()=>{service.db.close();rmSync(root,{recursive:true,force:true});});
  const created=randomUUID();
  const state={runtimes:[installed],instances:[],actions:[],reads:0};
  command=async(program,args,options)=>{
    assert.equal(program,'/usr/bin/xcrun');
    assert.equal(args[0],'simctl');
    if(args[1]==='list'&&args[2]==='devices')
      return {stdout:JSON.stringify({devices:{[runtime]:state.instances}})};
    if(args[1]==='list'&&args[2]==='runtimes'){
      assert.deepEqual(args,['simctl','list','runtimes','-j']);
      assert.ok(options.timeout<=1500);
      state.reads++;
      return {stdout:JSON.stringify({runtimes:state.runtimes})};
    }
    state.actions.push(args.slice(1));
    return {stdout:created+'\n'};
  };
  service.iosRuntimeCommand=command;
  const list=async(devices=[])=>fleet(service,{devices,issues:[]},{platform:'ios'});
  const create=id=>deviceAction(service,{platform:'ios',action:'create',id},true);
  const rows=()=>service.db.prepare('SELECT model,managed FROM devices').all();
  return {state,created,list,create,rows};
}

test('empty iOS fleet offers only supported installed runtime pairs, then registers and boots only the new simulator',async t=>{
  const {state,created,list,create,rows}=setup(t);
  state.runtimes.push(installed,{...installed,isAvailable:false,identifier:runtime+'-1'},
    {...installed,identifier:runtime.replace('iOS','tvOS')},{...installed,supportedDeviceTypes:undefined});
  const {devices,candidates}=await list();
  assert.deepEqual(devices,[]);
  assert.deepEqual(rows(),[]);
  assert.deepEqual(candidates.map(d=>[d.kind,d.name,d.os]),[['image',type.name,'iOS 18.5']]);
  assert.deepEqual((await list()).candidates,candidates);
  assert.equal(state.reads,1);
  assert.deepEqual(await create(candidates[0].id),{id:created});
  assert.equal(state.reads,2);
  assert.equal(state.actions.length,2);
  assert.match(state.actions[0][1],/^Test Lab · iPhone 16 · /);
  assert.deepEqual(state.actions[0].slice(2),[type.identifier,runtime]);
  assert.deepEqual(state.actions[1],['boot',created]);
  const [entry]=rows();
  assert.equal(rows().length,1);
  assert.equal(entry.managed,1);
  const model=JSON.parse(entry.model);
  assert.deepEqual([model.id,model.kind,model.runtime,model.deviceType],[created,'simulator',runtime,type.identifier]);
});

test('an unavailable runtime invalidates an already displayed selection before any writes',async t=>{
  const {state,list,create,rows}=setup(t);
  const {candidates}=await list();
  state.runtimes=[{...installed,isAvailable:false}];
  await assert.rejects(create(candidates[0].id),/重新检测/);
  assert.deepEqual(state.actions,[]);
  assert.deepEqual(rows(),[]);
  assert.deepEqual((await list()).candidates,[]);
});

test('an existing simulator remains the only template without additional runtime queries',async t=>{
  const {state,list,create,created}=setup(t);
  const id=randomUUID();
  const sim={platform:'ios',kind:'simulator',runtime,id,name:type.name,deviceType:type.identifier,state:'Shutdown'};
  state.instances=[{...sim,udid:id,deviceTypeIdentifier:type.identifier}];
  const {candidates}=await list([sim]);
  assert.deepEqual(candidates.map(d=>d.id),[id]);
  assert.deepEqual(await create(id),{id:created});
  assert.equal(state.reads,0);
  assert.deepEqual(state.actions[0].slice(2),[type.identifier,runtime]);
  assert.deepEqual(state.actions[1],['boot',created]);
});
