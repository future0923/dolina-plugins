import { writeSync, readFileSync,statSync, realpathSync } from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { blockedPrerequisite, groupResults } from './workflow.mjs';
import { relative, isAbsolute, sep } from 'node:path';

const codeIndex=process.env.PW_TEST_SOURCE_TRANSFORM===fileURLToPath(new URL('./coverage.cjs',import.meta.url))
  ?await import('./code-index.mjs').catch(()=>undefined):undefined;

const hash=value=>createHash('sha256').update(value).digest('hex');
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
function baseline(result){
  const entries=result.annotations?.filter(a=>a.type==='_testlab.baseline');
  if(!entries?.length)return;
  if(entries.length!==1)return {conflict:true};
  try{
    const value=entries[0].description;
    if(typeof value==='string'&&value.length<=256){
      const {build,data,dependencies}=JSON.parse(value);
      if([build,data,dependencies].every(hex))return {build,data,dependencies};
    }
  }catch{}
  return {conflict:true};
}
// Links refer to the observation array of this attempt. Never store check
// values, page text, arguments or a proposed solution in the method index.
function localEffects(result,hits,helpers,facts,checks) {
  const effects=[];
  for(const {type,description} of result.annotations??[]){
    if(type!=='_testlab.effect'||typeof description!=='string'||effects.length>=64)continue;
    const match=/^([a-f0-9]{64}):([a-f0-9-]{36})$/.exec(description);
    const key=match&&hits?.get(match[1])?.[0];
    if(!key||!helpers.some(([k])=>k===key))continue;
    const id=match[2];
    const after=facts.findIndex(f=>f.id===id&&(f.kind==='prerequisite'&&f.phase==='verify'&&f.value==='ready'||
      f.kind==='groupCheck'&&f.value==='passed'));
    if(after<0)continue;
    const {kind,label,group}=facts[after];
    let before;
    if(kind==='prerequisite'){
      const steps=facts.filter(f=>f.kind===kind&&f.id===id);
      const dispatch=steps.findIndex(f=>f.phase==='recover'&&f.value==='dispatch');
      if(dispatch<1||steps[dispatch-1].phase!=='read'||steps[dispatch-1].value!=='missing'||
          steps.at(-1)!==facts[after]||steps.some((f,i)=>f.seq!==i||f.label!==label||
            (i!==dispatch&&i!==dispatch-1&&i!==steps.length-1&&f.value!=='pending')))continue;
      before=facts.indexOf(steps[dispatch-1]);
    } else {
      const matching=checks.filter(c=>c.data.label===label);
      const check=matching[0]?.data;
      if(matching.length!==1||!Object.hasOwn(check,'actual')||!Object.hasOwn(check,'expected')||
        !isDeepStrictEqual(check.actual,check.expected))continue;
      const steps=facts.filter(f=>f.kind===kind&&f.group===group&&f.label===label);
      if(steps.length!==2||steps[0].value!=='planned'||steps[1]!==facts[after])continue;
      before=facts.indexOf(steps[0]);
    }
    if(before>=0&&before<after)effects.push({key,kind,before,after});
  }
  return effects;
}

function workerInputs(test,result){
  const value=result.annotations?.find(a=>a.type==='_testlab.loaded')?.description;
  if(!codeIndex||typeof value!=='string'||value.length>70000)return;
  try{
    const {modules,overflow}=JSON.parse(value);
    if(!modules||typeof modules!=='object'||Array.isArray(modules)||typeof overflow!=='boolean')return;
    const pairs=Object.entries(modules);
    if(!pairs.length||pairs.length>512||pairs.some(([key,digest])=>!hex(key)||digest!==null&&!hex(digest)))return;
    const spec=modules[hash(relative(process.cwd(),test.location.file).split(sep).join('/'))];
    return {spec,kit:modules[hash('kit/index.ts')],modules,overflow};
  }catch{return;}
}

function evidence(attachment) {
  if (attachment.contentType !== 'application/vnd.dolina.testlab+json' ||
      !['observe', 'check', 'http'].includes(attachment.name) || !attachment.body || attachment.body.length > 16384) return;
  try {
    const data = JSON.parse(attachment.body);
    if (data && typeof data.label === 'string') return {kind: attachment.name, data};
  } catch { /* A malformed attachment remains available in the HTML report. */ }
}

function stepPlan(test,inferred) {
  const annotation=test.annotations?.find(a=>a.type==='testlab.steps');
  const value=annotation?.description;
  if(/^[1-9]\d{0,4}$/.test(value)&&Number(value)<=10000)return {plannedSteps:Number(value)};
  let titles=inferred;
  if(annotation){
    if(typeof value!=='string'||value.length>65536)return;
    try {titles=JSON.parse(value);} catch {return;}
  }
  if(!Array.isArray(titles)||!titles.length||titles.length>10000||
    titles.some(t=>typeof t!=='string'||!t.trim()||t.length>180||/[\x00-\x1f]/.test(t))||
    new Set(titles).size!==titles.length)return;
  return {plannedSteps:titles.length,plannedStepTitles:titles};
}

export default class Reporter {
  steps = new WeakMap();
  serial = 0;
  captured = new WeakSet();
  buildTests = new Set();
  blockedCases = new Set();
  plans = new Map();
  phase = null;


  capture(test, result, attachment, stepId) {
    if (this.captured.has(attachment) || !['image/png','image/jpeg','text/plain'].includes(attachment.contentType)) return;
    const max = attachment.contentType === 'text/plain' ? 65536 : 2 * 1024 * 1024;
    let body = attachment.body;
    if (!body && attachment.path) {
      const dir = test.parent.project()?.outputDir;
      if (!dir) return;
      try {
        const file = realpathSync(attachment.path);
        const path = relative(realpathSync(dir), file);
        if (path.startsWith('..') || isAbsolute(path) || statSync(file).size > max) return;
        body = readFileSync(file);
      } catch { return; }
    }
    if (!body?.length || body.length > max) return;
    this.captured.add(attachment);
    this.emit('artifact', {caseId:test.id, attempt:result.retry, stepId, name:attachment.name.slice(0,160),
      contentType:attachment.contentType, body:body.toString('base64')});
  }

  emit(kind, data) {
    const line = Buffer.from(JSON.stringify({ kind, ...data }) + '\n');
    let written = 0;
    while (written < line.length) written += writeSync(3, line, written, line.length - written);
  }

  onBegin(config, suite) {
    if(codeIndex) {
      try {
        const {hits,files,rows,skipped,truncated}=codeIndex.indexSuite(process.cwd());
        this.staticInputs=new Map();
        this.hits=hits;
        this.inputs=new Map(rows.map(row=>[row.key,files.get(row.file).inputs]));
        for(const test of suite.allTests()){
          const path=relative(process.cwd(),test.location.file).split(sep).join('/');
          const candidates=files.get(path)?.cases.filter(c=>c.line===test.location.line);
          const mod=files.get(path);
          if(mod&&!skipped.length&&!truncated&&mod.inputs.every(([f])=>!files.get(f).openInputs))
            this.staticInputs.set(test.id,mod.inputs);
          if(candidates?.length===1&&candidates[0].stepTitles)this.plans.set(test.id,candidates[0].stepTitles);
        }
      } catch {}
    }
    this.root = config.rootDir;
    if (process.env.TESTLAB_SOURCE_RECEIPT) {
      const receipt=JSON.parse(process.env.TESTLAB_SOURCE_RECEIPT);
      const revisions = new Set(receipt.builds.map(build => build.commit).filter(Boolean));
      config.metadata['App source'] = revisions.size > 1 ? receipt.app : receipt.app+' · '+receipt.revision+' · '+receipt.commit;
      for (const build of receipt.builds) {
        if (build.revision && build.commit) config.metadata[build.platform+' source'] = build.revision+' · '+build.commit;
      }
      for (const build of receipt.builds) config.metadata[build.platform+' build']=build.appId+' '+build.version+' · '+build.sha256;
    }
    const tests=suite.allTests();
    for (const test of tests) {
      if (test.parent.project()?.metadata?.testlab?.phase === 'build') this.buildTests.add(test.id);
    }
    const plannedByProject = Object.create(null);
    for (const test of tests) {
      if (this.buildTests.has(test.id)) continue;
      const name = test.parent.project()?.name ?? '';
      plannedByProject[name] = (plannedByProject[name] ?? 0) + 1;
    }
    // Before the first hook runs, expose plans only where a platform can
    // be associated with one unambiguous case. Build projects don't count.
    const singlePlans=Object.create(null);
    for (const test of tests) {
      if (this.buildTests.has(test.id)) continue;
      const name=test.parent.project()?.name??'';
      if (plannedByProject[name]!==1) continue;
      const plan=stepPlan(test,this.plans.get(test.id));
      if(plan)singlePlans[name]=plan;
    }
    this.emit('run.begin', {total: tests.length-this.buildTests.size, plannedByProject,
      ...(Object.keys(singlePlans).length&&{singlePlans}),projects: config.projects.map(p => p.name)});
  }

  onTestBegin(test, result) {
    const build=this.buildTests.has(test.id);
    const phase=build ? 'building' : 'running';
    if (phase !== this.phase) {this.phase=phase;this.emit('run.phase',{phase,title:test.title});}
    if (build) return;
    this.emit('case.begin', { atMs:result.startTime.getTime(),caseId: test.id, project: test.parent.project()?.name,
      ...stepPlan(test,this.plans.get(test.id)),
      deviceLabel: test.parent.project()?.metadata?.testlab?.deviceLabel,
      ...(this.hits&&{sourceFile:relative(process.cwd(),test.location.file).split(sep).join('/')}),
      title: test.title, file: relative(this.root, test.location.file), line: test.location.line,
      attempt: result.retry, tags: test.tags });
  }

  onStepBegin(test, result, step) {
    if(this.buildTests.has(test.id)) return;
    const stepId = String(++this.serial);
    this.steps.set(step, stepId);
    this.emit('step.begin', { atMs:step.startTime.getTime(),caseId: test.id, attempt: result.retry, stepId,
      parentId: this.steps.get(step.parent), title: step.title, category: step.category });
  }

  onStepEnd(test, result, step) {
    if(this.buildTests.has(test.id)) return;
    for (const attachment of step.attachments ?? []) this.capture(test,result,attachment,this.steps.get(step.category === 'test.attach' ? step.parent : step));
    if (step.category==='test.attach') {
      for (const attachment of step.attachments ?? []) {
        const assist=attachment.name==='assistance' && attachment.contentType==='application/vnd.dolina.assistance+json';
        if (!assist&&(attachment.name!=='user-wait'||attachment.contentType!=='application/vnd.dolina.user-wait+json'))continue;
        if (!attachment.body || attachment.body.length>(assist?16384:2048))continue;
        let data;
        try { data=JSON.parse(attachment.body); } catch { continue; }
        if(assist&&data?.entryFrame===true){
          // TestInfo.attach creates one child step per attachment. The image
          // must be the immediately preceding sibling under this same owner.
          const siblings=step.parent?.steps;
          const previous=siblings?.at(-2);
          const image=previous?.attachments?.[0];
          if(typeof data.id!=='string'||siblings?.at(-1)!==step||previous?.category!=='test.attach'||previous.error||
            previous.attachments?.length!==1||!this.captured.has(image)||!image.body||
            !['image/png','image/jpeg'].includes(image.contentType)||
            image.name!==`entry-${data.id}.${image.contentType==='image/png'?'png':'jpg'}`)
            delete data.entryFrame;
        }
        if (Number.isFinite(data?.testTimeout) && data.testTimeout>0) {
          data.deadlineAt=Math.min(data.deadlineAt,result.startTime.getTime()+data.testTimeout);
        }
        this.emit(assist?'assist.wait':'user.wait',{caseId:test.id,attempt:result.retry,stepId:this.steps.get(step.parent),data});
      }
    }
    const records = (step.attachments ?? []).map(evidence).filter(Boolean);
    if (step.category==='test.attach') for (const {kind,data} of records) {
      if (kind==='observe' && data.kind==='restore') this.emit('data.restore',{
        caseId:test.id,attempt:result.retry,label:data.label,value:data.value
      });
    }
    this.emit('step.end', { caseId: test.id, project:test.parent.project()?.name, attempt: result.retry, stepId: this.steps.get(step),
      evidence: records.length ? records : undefined, evidenceStepId: step.category === 'test.attach' ? this.steps.get(step.parent) : undefined,
      skipped: step.annotations?.some(annotation => annotation.type === 'skip') || undefined,
      durationMs: step.duration, error: step.error?.message?.slice(0, 2048) });
  }

  onTestEnd(test, result) {
    if (this.buildTests.has(test.id)) {
      if (result.error) this.emit('runner.error',{phase:'building',message:result.error.message?.slice(0,2048)});
      return;
    }
    for (const attachment of result.attachments) {
      this.capture(test,result,attachment);
      const record = evidence(attachment);
      if (record) this.emit(record.kind, { caseId: test.id, attempt: result.retry, data: record.data });
    }
    const keys=result.annotations?.find(a=>a.type==='_testlab.helpers')?.description?.split(',')??[];
    const loaded=workerInputs(test,result);
    if(loaded)loaded.closed=!!this.staticInputs?.get(test.id)?.every(([file,digest])=>loaded.modules[hash(file)]===digest);
    const helpers=keys.slice(0,256).map(k=>this.hits?.get(k)).filter(Boolean).map(pair=>{
      if(!loaded)return pair;
      const [key]=pair;
      const inputs=this.inputs.get(key).map(([path])=>[path,loaded.modules[hash(path)]]);
      if(inputs.some(([,digest])=>!digest)){
        loaded.incomplete=true;
        return pair;
      }
      const actual=hash(JSON.stringify(inputs));
      if(pair[1]!==actual)loaded.indexChanged=true;
      return [key,actual];
    });
    if(loaded&&helpers.length!==keys.length)loaded.incomplete=true;
    const records=result.attachments.map(evidence).filter(Boolean);
    const checks=records.filter(e=>e.kind==='check');
    const restores=records.filter(e=>e.kind==='observe'&&e.data.kind==='restore');
    const pending=new Map();
    for(const {data:{label,value}} of restores){
      const count=pending.get(label)??0;
      pending.set(label,value==='pending'?count+1:value==='verified'&&count>0?count-1:NaN);
    }
    const facts=records.filter(e=>e.kind==='observe').map(e=>e.data);
    const grouped=groupResults(facts);
    const failed=grouped.some(c=>c.value==='failed');
    const blocked=blockedPrerequisite(facts)||grouped.some(c=>c.value==='blocked');
    const incomplete=blocked||grouped.some(c=>!['passed','not_applicable'].includes(c.value));
    if(incomplete)this.blockedCases.add(test.id);
    else this.blockedCases.delete(test.id);
    const proven=!incomplete&&[...pending.values()].every(n=>n===0)&&!!checks.length&&checks.every(({data})=>Object.hasOwn(data,'actual')&&
      Object.hasOwn(data,'expected')&&isDeepStrictEqual(data.actual,data.expected));
    const effects=loaded&&helpers.length&&[...pending.values()].every(n=>n===0)
      ?localEffects(result,this.hits,helpers,facts,checks):[];
    this.emit('case.end', { loaded,...(effects.length&&{effects}), baseline:baseline(result), project:test.parent.project()?.name, ...(helpers.length&&{helpers,proven}), caseId: test.id, attempt: result.retry, result: result.status,
      ...(blocked&&{prerequisiteBlocked:true}),...(failed&&{groupAssertionFailed:true}),
      // Preserve Playwright's attempt status, but a caught failure must not
      // publish a successful case or release a platform as successful.
      outcome: incomplete&&result.status==='passed'?'unexpected':test.outcome(),
      durationMs: result.duration, error: result.error?.message?.slice(0, 2048) });
  }

  onStdOut(chunk, test) { this.buildOutput(chunk, test); }
  onStdErr(chunk, test) { this.buildOutput(chunk, test); }
  buildOutput(chunk, test) {
    if (!test || !this.buildTests.has(test.id)) return;
    this.buildLogSize ??= 0;
    const text = String(chunk).slice(0, 16384 - this.buildLogSize);
    if (text) {
      this.buildLogSize += text.length;
      this.emit('build.log', {text});
    }
  }
  onError(error) { this.emit('runner.error', { message: error.message?.slice(0, 2048) }); }
  onEnd(result) {
    const status=result.status==='passed'&&this.blockedCases.size?'failed':result.status;
    this.emit('run.end', {status,durationMs:result.duration});
  }
}
