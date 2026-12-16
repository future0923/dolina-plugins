// Explicit projection, never serialize a local report wholesale. In particular
// exclude raw errors, screenshots, request bodies, file URLs and conversation IDs.
import {createHash} from 'node:crypto';
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const privateKey = /password|passwd|secret|token|credential|cookie|authorization|api.?key|session.?id|验证码|密码|口令|手机|邮箱/i;
function label(value) {
  if (typeof value !== 'string') return undefined;
  if (privateKey.test(value) || /Bearer\s|[a-z]+:\/\/|\b\d{11,}\b|\S+@\S+\.|\/(Users|private|home)\//i.test(value)) return '[已隐藏]';
  return value.replace(/[\x00-\x1f]/g,' ').slice(0,200);
}
const number = x => Number.isFinite(x) && Math.abs(x) < 1e10 ? x : undefined;
function check(data) {
  const name = label(data?.label);
  const value = x => name && name !== '[已隐藏]' && (typeof x === 'boolean'||number(x)!==undefined) ? x : undefined;
  return {label:name,rule:label(data.rule),unit:label(data.unit),expected:value(data.expected),actual:value(data.actual)};
}
const attachments = list => list?.map(a=>({id:a.id,contentType:a.contentType,bytes:a.bytes,purged:a.purged}));
export function sharedReport({run,summary,cases,diagnoses}, binding) {
  const {state,startedAt,endedAt,projects} = run;
  const {version:suiteVersion,digest:suiteDigest,flow} = binding;
  const select = build => ({
    platform:label(build.platform),revision:label(build.revision),commit:label(build.commit),
    version:label(build.version),sha256:label(build.sha256)
  });
  return {state,startedAt,endedAt,projects,environment:label(run.environment),scheduled:!!run.sourcePlan,
    suiteVersion,suiteDigest,flow,summary,source:run.source && {...select(run.source),builds:run.source.builds.map(select)},
    diagnoses:diagnoses.map(d=>({caseId:d.caseId,category:d.category,at:d.at,
      verified:d.verified.length,inferred:d.inferred.length,missing:d.missing.length})),
    cases:cases.map(c=>({caseId:c.caseId,title:label(c.title),project:label(c.project),result:c.result,
      file:c.file && !/^([/\\]|[a-z]:)|\.\./i.test(c.file) ? label(c.file) : undefined,line:number(c.line),
      attempts:c.attempts.map(a=>({status:a.status,durationMs:number(a.durationMs),checks:a.checks.map(check),
        artifacts:attachments(a.artifacts),steps:a.steps.filter(s=>s.semantic || s.evidence || s.artifacts || s.error)
          .map(s=>({id:s.stepId,parent:s.parentId,title:s.semantic==='business' ? label(s.title) : label(s.category),
            durationMs:number(s.durationMs),failed:!!s.error,skipped:s.skipped,
            checks:s.evidence?.filter(e=>e.kind==='check').map(e=>check(e.data)),
            http:s.evidence?.filter(e=>e.kind==='http').map(({data})=>({method:label(data.method),status:number(data.status),durationMs:number(data.durationMs)})),
            artifacts:attachments(s.artifacts)}))}))}))};
}
