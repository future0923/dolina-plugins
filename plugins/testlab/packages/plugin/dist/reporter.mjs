import { writeSync, readFileSync,statSync, realpathSync } from 'node:fs';
import {fileURLToPath} from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { relative, isAbsolute } from 'node:path';

const codeIndex=process.env.PW_TEST_SOURCE_TRANSFORM===fileURLToPath(new URL('./coverage.cjs',import.meta.url))
  ?await import('./code-index.mjs').catch(()=>undefined):undefined;

function evidence(attachment) {
  if (attachment.contentType !== 'application/vnd.dolina.testlab+json' ||
      !['observe', 'check', 'http'].includes(attachment.name) || !attachment.body || attachment.body.length > 16384) return;
  try {
    const data = JSON.parse(attachment.body);
    if (data && typeof data.label === 'string') return {kind: attachment.name, data};
  } catch { /* A malformed attachment remains available in the HTML report. */ }
}

export default class Reporter {
  steps = new WeakMap();
  serial = 0;
  captured = new WeakSet();
  buildTests = new Set();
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
      try {this.hits=codeIndex.indexSuite(process.cwd()).hits;} catch {}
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
    this.emit('run.begin', {total: tests.length-this.buildTests.size, plannedByProject, projects: config.projects.map(p => p.name)});
  }

  onTestBegin(test, result) {
    const build=this.buildTests.has(test.id);
    const phase=build ? 'building' : 'running';
    if (phase !== this.phase) {this.phase=phase;this.emit('run.phase',{phase,title:test.title});}
    if (build) return;
    const count=test.annotations?.find(a=>a.type==='testlab.steps')?.description;
    this.emit('case.begin', { atMs:result.startTime.getTime(),caseId: test.id, project: test.parent.project()?.name,
      ...(/^[1-9]\d{0,4}$/.test(count)&&Number(count)<=10000&&{plannedSteps:Number(count)}),
      deviceLabel: test.parent.project()?.metadata?.testlab?.deviceLabel,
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
        if (attachment.name!=='user-wait' || attachment.contentType!=='application/vnd.dolina.user-wait+json'
          || !attachment.body || attachment.body.length>2048) continue;
        let data;
        try { data=JSON.parse(attachment.body); } catch { continue; }
        if (Number.isFinite(data?.testTimeout) && data.testTimeout>0) {
          data.deadlineAt=Math.min(data.deadlineAt,result.startTime.getTime()+data.testTimeout);
        }
        this.emit('user.wait',{caseId:test.id,attempt:result.retry,stepId:this.steps.get(step.parent),data});
      }
    }
    const records = (step.attachments ?? []).map(evidence).filter(Boolean);
    if (step.category==='test.attach') for (const {kind,data} of records) {
      if (kind==='observe' && data.kind==='restore') this.emit('data.restore',{
        caseId:test.id,attempt:result.retry,label:data.label,value:data.value
      });
    }
    this.emit('step.end', { caseId: test.id, attempt: result.retry, stepId: this.steps.get(step),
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
    const helpers=keys.slice(0,256).map(k=>this.hits?.get(k)).filter(Boolean);
    const records=result.attachments.map(evidence).filter(Boolean);
    const checks=records.filter(e=>e.kind==='check');
    const restores=records.filter(e=>e.kind==='observe'&&e.data.kind==='restore');
    const pending=new Map();
    for(const {data:{label,value}} of restores){
      const count=pending.get(label)??0;
      pending.set(label,value==='pending'?count+1:value==='verified'&&count>0?count-1:NaN);
    }
    const proven=[...pending.values()].every(n=>n===0)&&!!checks.length&&checks.every(({data})=>Object.hasOwn(data,'actual')&&
      Object.hasOwn(data,'expected')&&isDeepStrictEqual(data.actual,data.expected));
    this.emit('case.end', { ...(helpers.length&&{helpers,proven,project:test.parent.project()?.name}), caseId: test.id, attempt: result.retry, result: result.status,
      outcome: test.outcome(), durationMs: result.duration, error: result.error?.message?.slice(0, 2048) });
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
  onEnd(result) { this.emit('run.end', { status: result.status, durationMs: result.duration }); }
}
