import {appendFileSync,cpSync,mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {stageDeviceStub} from './device-stub.mjs';

// Copied into a disposable staging directory only. Keep the package's actual
// writer, run scheduler, Playwright processes, reporter and MCP transport.
function installDevices(service, devices, apps, mutation) {
  for(const d of devices)
    mutation(service.db,'register').run(d.platform+':'+d.id,JSON.stringify(d),0);
  service.usbPhoneHints=async()=>[];
  service.studioAvdHome=null;
  service.inventory=async()=>({devices,issues:[]});
  service.onlineSimulators=async()=>devices;
  service.ensureAndroidScreen=async()=>{};
  service.probeInstallation=async(d,app)=>!d?{state:'offline'}:
    app===apps[d.platform]?{state:'installed',version:'1.2',build:'42'}:{state:'missing'};
  service.iosDriver=async()=>({state:'matched',path:'/mock/driver.xctestrun'});
  service.verifyIOSSnapshot=async()=>{};
}

// Observe the MCP boundary, including concurrent calls on different sockets.
// Never persist prompts, tool arguments, errors or raw reply bodies.
function observe(trace,append,hash,scope) {
  const allowed=new Set(['run_start','run_retry','run_status','run_wait_any','run_list','run_report','run_cancel',
    'project_inspect','case_discover','case_repair','diagnosis_save','project_lesson_save',
    'workspace_snapshot','http_request','device_list','app_check','doctor','environment_check']);
  const pending=new Map();
  const write=row=>append(trace,JSON.stringify({at:Date.now(),...row})+'\n',{mode:0o600});
  const runId=id=>typeof id==='string'&&/^[a-f0-9-]{32,36}$/i.test(id)?id:undefined;
  const digest=text=>typeof text==='string'&&text?hash('sha256').update(text).digest('hex').slice(0,12):undefined;
  const rejection=message=>{
    if(message==='Invalid tool arguments')return 'INVALID_TOOL_ARGUMENTS';
    if(message?.startsWith('Only isolated')||message?.startsWith('Only the isolated'))return 'QA_SCOPE';
    return /^(?:WRITE|REQUEST|ROUNDTRIP|IDENTITY|CATALOG|SETUP|RUN)_[A-Z_]{2,48}\b/.exec(message)?.[0]??'REJECTED';
  };
  function permitsRecovery(tool,args,meta) {
    if(['run_retry','http_request','case_repair'].includes(tool))return false;
    if(tool==='app_check')return args.platform==='android'&&args.app===scope.appId&&
      (!args.device||args.device===scope.androidDevice);
    if(tool!=='run_start')return true;
    const android=projects=>Array.isArray(projects)&&projects.length===1&&projects[0]==='android';
    const only=(value,map,expected)=>map===undefined?value===expected:
      value===undefined&&map?.android===expected&&Object.keys(map).length===1;
    if(meta['dolina/userGesture']||meta['dolina/managedRead']||!meta['dolina/sourceConversation']||
      args.environment!=='local'||!android(args.projects)||args.androidDevice!==scope.androidDevice||args.iosDevice||
      !only(args.appId,args.appIds,scope.appId)||args.apiAccount||!args.catalogKey)return false;
    const grant=args.writeScope;
    if(scope.sequence)return !!grant&&android(grant.projects)&&Object.keys(grant).length===2&&
      JSON.stringify(grant.accountSequence)===JSON.stringify(scope.sequence);
    if(scope.accountTags){
      // Constrain the fixture to the three disposable accounts. The service
      // must validate the batch order and the agent must choose each account.
      return !!grant&&android(grant.projects)&&!grant.accountPool&&!grant.dataTags&&
        !grant.identityRunId&&!grant.recoverRunId&&!grant.verifyRunId&&
        scope.accountTags.some(tag=>only(grant.accountTag,grant.accountTags,tag));
    }
    if(args.stability)return false;
    if(!grant)return true;
    return android(grant.projects)&&!grant.accountPool&&!grant.dataTags&&
      (grant.identityRunId===undefined?only(grant.accountTag,grant.accountTags,scope.accountTag):
        !!runId(grant.identityRunId)&&!grant.accountTag&&!grant.accountTags);
  }
  return {
    // Record a start before schema validation. A rejected call has no run,
    // and a replayed request can have a receipt without a second operation.
    start(id,tool,args,meta={}) {
      if(!scope||tool!=='run_start')return;
      const grant=args?.writeScope;
      const mode=!grant?'read':grant.recoverRunId?'recover':grant.verifyRunId?'verify':'write';
      const entry={tool,mode,source:digest(meta['dolina/sourceConversation']),
        ...(scope.accountTags&&{batch:digest(args?.stability?.id),
          round:Number.isSafeInteger(args?.stability?.round)?args.stability.round:undefined,
          profile:scope.sequence?undefined:scope.accountTags.indexOf(grant?.accountTag??grant?.accountTags?.android)}),
        turn:digest(meta['dolina/sourceTurn']),original:runId(grant?.recoverRunId??grant?.verifyRunId)};
      pending.set(id,entry);
      write({phase:'request',...entry});
    },
    request(id,tool,args,meta) {
      if(!allowed.has(tool)||args.writeScope&&(!scope||tool!=='run_start')||args.allowTestData||args.source||
        (tool==='http_request'&&(args.environment!=='local'||args.authenticated||args.operation)))throw Error('Only isolated paired QA is available');
      if(scope&&!permitsRecovery(tool,args,meta))throw Error('Only the isolated Android QA target is available');
      if(scope&&tool==='run_start')return;
      if(meta['dolina/userGesture']||meta['dolina/managedRead'])return;
      const source=digest(meta['dolina/sourceConversation']);
      const projects=Array.isArray(args.projects)?args.projects.filter(p=>['ios','android','api'].includes(p)):undefined;
      const entry={tool,source,...(tool==='project_lesson_save'&&{linked:!!args.helper}),runId:runId(args.runId),projects,afterSeq:Number.isSafeInteger(args.afterSeq)?args.afterSeq:undefined};
      if(tool==='project_inspect'){
        entry.targeted=!!(args.lessons?.caseId||args.lessons?.query||args.reuse?.query);
        entry.exactHelper=!!args.reuse?.helper;
      }
      pending.set(id,entry);
      write({phase:'request',...entry});
    },
    reply({id,result,error}) {
      const entry=pending.get(id);
      if(!entry)return;
      pending.delete(id);
      const ok=!error&&!result?.isError;
      const code=!ok&&entry.mode?rejection(error?.message??result?.content?.[0]?.text):undefined;
      const value=ok?JSON.parse(result.content[0].text):null;
      // The disposable phone emulates a physical transport to exercise the
      // production eligibility checks. Preserve that type but expose where
      // these observations actually came from. Never touch stored evidence.
      if(scope&&entry.tool==='run_report'&&value?.run){
        result.content[0].text=JSON.stringify({evidenceOrigin:{
          device:'synthetic',data:'synthetic',
          detail:'本次使用隔离模拟驱动和合成账号。设备类型仅表示模拟的接口，未连接实际手机。'
        },...value});
      }
      const results=entry.tool==='run_wait_any'&&value?.results?.length?value.results:[value];
      for(const result of results) {
        const state=result?.run?.state??result?.state;
        write({phase:'reply',...entry,ok,runId:runId(result?.runId??result?.run?.id)??entry.runId,
          ...(entry.mode&&(ok?{deduplicated:result?.deduplicated===true}:{code})),
          state:['running','queued','building','passed','failed','cancelled','canceled'].includes(state)?state:undefined,
          ...(entry.tool==='run_report'&&{fullRegression:result?.acceptance?.fullRegression===true,review:!!result?.lessonReview}),
          ...(scope&&result?.recoveryProof&&{proof:result.recoveryProof.state==='verified',verification:runId(result.recoveryProof.verificationRunId)}),
          ...(entry.tool==='project_inspect' && result?.preflight?.quality&&{quality:true}),
          ...(entry.tool==='run_report' && result?.efficiencyReview&&{efficiency:true}),
          ...(entry.tool==='project_inspect' && {
            changedHit:result?.preflight?.lessons?.some(l=>l.reason==='helper_changed')===true,
            unfiltered:result?.preflight?.lessons?.some(l=>l.recheck&&(l.solution||l.helper))===true,
            local:result?.preflight?.stepEvidence?.some(e=>e.local?.kind==='groupCheck')===true,
            changed:result?.preflight?.lessons?.some(l=>l.reason==='helper_changed'&&l.recheck&&!l.solution&&!l.helper)===true,
            recommended:result?.preflight?.lessons?.some(l=>!!l.solution)===true
          }),
          ...(entry.tool==='project_lesson_save'&&{verified:result?.saved===true&&result?.recheck===false&&entry.linked}),
          changes:!!(result?.projectResults?.length||result?.changes?.length||result?.caseFailures?.length)});
      }
    }
  };
}

export function stagePairedService(sourcePkg,targetPkg,dataRoot,recoveryAccount,sequence) {
  mkdirSync(dirname(targetPkg),{recursive:true});
  mkdirSync(targetPkg);
  mkdirSync(dirname(dataRoot),{recursive:true});
  mkdirSync(dataRoot,{mode:0o700});
  cpSync(sourcePkg,targetPkg,{recursive:true});
  const trace=join(dataRoot,'paired-trace.ndjson');
  const targets={iosDevice:'00000000-1234567890ABCDEF',androidDevice:'test-android',
    appIds:{ios:'org.example.ios',android:'org.example.android'}};
  const scope=recoveryAccount?{...(Array.isArray(recoveryAccount)?{accountTags:recoveryAccount}:{accountTag:recoveryAccount}),
    androidDevice:targets.androidDevice,appId:targets.appIds.android,sequence}:null;
  const devices=(scope?['android']:['ios','android']).map(platform=>({platform,id:targets[platform+'Device'],kind:'device',name:(scope?'隔离模拟驱动 · ':'QA ')+platform,state:'device'}));
  const driver=stageDeviceStub(dataRoot);
  if(!scope)appendFileSync(driver,"\nexport function createAgentDeviceClient(){throw Error('No physical device in paired QA');}\n");
  function patch(file,replacements) {
    const path=join(targetPkg,'dist',file+'.mjs');
    let code=readFileSync(path,'utf8');
    for(const [anchor,replacement] of replacements) {
      if(code.split(anchor).length!==2)throw Error('Unexpected '+file+' fixture anchor: '+anchor);
      code=code.replace(anchor,()=>replacement);
    }
    writeFileSync(path,code);
  }
  const endpoint='const { dir, project, socketPath } = endpoint();';
  const runs='const runs = new Runs(project,undefined,native ? new NativeDatabase(dir,project) : undefined);';
  patch('server',[
    [endpoint,`import {mutation} from './writer.mjs';
      import {dirname} from 'node:path';
      import {realpathSync} from 'node:fs';
      ${endpoint}
      if(realpathSync(dirname(dir))!==${JSON.stringify(realpathSync(dataRoot))})throw Error('Unexpected QA data root');`],
    [runs,`${runs}
      (${installDevices})(runs,${JSON.stringify(devices)},${JSON.stringify(targets.appIds)},mutation);`]
  ]);
  const list='export async function deviceList({platforms,physicalOnly=false,simulatorPlatforms,includeTransport=false,stage} = {}) {';
  patch('devices',[[list,`${list}\n  return {devices:${JSON.stringify(devices)}.filter(d=>!platforms||platforms.includes(d.platform)),issues:[]};`]]);
  const serve='export function serveClient(socket, service, admission) {';
  const send="const send = body => socket.write(JSON.stringify({jsonrpc: '2.0', ...body}) + '\\n');";
  const args='const args = params.arguments ?? {};';
  const meta='const meta = params._meta ?? {};';
  patch('protocol',[
    [serve,`import {appendFileSync} from 'node:fs';
      import {createHash} from 'node:crypto';
      ${serve}
      const audit=(${observe})(${JSON.stringify(trace)},appendFileSync,createHash,${JSON.stringify(scope)});`],
    [send,`const send = body => {audit.reply(body); return socket.write(JSON.stringify({jsonrpc:'2.0',...body})+'\\n');};`],
    [args,args+'\n      audit.start(id,params.name,args,params._meta??{});'],
    [meta,meta+'\n      audit.request(id,params.name,args,meta);']
  ]);
  return {trace,targets,driver};
}
