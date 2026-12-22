import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,renameSync,rmSync} from 'node:fs';
import {join} from 'node:path';

// Build diagnostics are classified locally. Never persist the compiler log,
// command, repository path, signing identity or any credentials.
export const hints={
  build_error:'检查首个编译错误和构建脚本，使用隔离副本验证替代方案。',
  simulator_sdk:'模拟器架构或依赖平台冲突。先核对 SDK 支持的平台，再核对已获授权的真机和已装应用。',
  dependencies:'核对工作区、缺失模块、Pods 锁文件和依赖产物。先查现有缓存，按已有授权补齐依赖。',
  signing:'重新核对目标的开发团队、本机签名身份和匹配设备的描述文件。证书与描述文件缺一不可。',
  scheme:'根据工程选择 App Scheme。',
  linker:'链接失败。核对缺失符号、SDK 平台及依赖版本。',
  installed:'构建与安装校验通过，启动和用例结果需另行确认。',
};
export function diagnosis(code,e,target) {
  const advice=[hints[code]??hints.build_error];
  if(code==='dependencies'&&e?.pods==='matched')
    advice.push('锁文件一致。核实实际工作区、目标依赖图、头文件和模块产物，不能只凭缺模块判定未安装。');
  if(target==='simulator') {
    if(e?.podSimulatorExclusions?.length)
      advice.push('比对 Pods 模拟器架构排除项和主目标的实际架构，核实是否影响失败目标。');
    if(Array.isArray(e?.sdks)&&e.sdks.some(s=>s.linked&&s.platforms?.includes('ios')&&!s.platforms.includes('simulator')))
      advice.push('链接候选包含真机切片。检查该架构对应的模拟器切片、XCFramework 变体与实际链接路径，再判断是否阻塞。');
    if(e?.targets?.designedForMobile)
      advice.push('可在隔离副本验证 Designed for iPhone/iPad 的构建条件，单独核实启动和自动化能力。');
    if(e?.targets?.iphone)
      advice.push('确认真机是否已安装目标版本。切换设备、构建和安装沿用已有授权，缺少授权才问。');
  }
  if(e?.identity==='missing')advice.push('未找到匹配的可用开发签名身份。核对团队、证书与私钥。');
  if(e?.truncated)advice.push('扫描有截断，按实际链接路径补查。');
  return advice.join(' ');
}
export function classifyBuild(message) {
  if(/provisioning profile|No profiles for|requires a development team|signing certificate|no signing identity/i.test(message))return 'signing';
  if(/building for ['"]?iOS[ -]simulator.*(?:built for|linking in)|None of the architectures.*EXCLUDED_ARCHS|does not contain.*architecture.*simulator/i.test(message))return 'simulator_sdk';
  if(/PODS_MISMATCH|PODS_MISSING|Unable to resolve module|No such module|file not found|Could not resolve package|Could not resolve all files/i.test(message))return 'dependencies';
  if(/SCHEME_REQUIRED|APP_TARGET_REQUIRED/.test(message))return 'scheme';
  if(/Undefined symbols|symbol\(s\) not found for architecture|linker command failed/i.test(message))return 'linker';
}
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const file=(service,repository)=>join(service.dir,'build-notes-'+digest([service.team?.scope??null,repository])+'.json');
function rows(service,repository) {
  try {
    const notes=JSON.parse(readFileSync(file(service,repository),'utf8'));
    return Array.isArray(notes)?notes.filter(n=>Object.hasOwn(hints,n?.code)).slice(0,20):[];
  } catch {return [];}
}
export function toolchain() {
  try {return execFileSync('/usr/bin/xcodebuild',['-version'],{encoding:'utf8',timeout:5000,stdio:['ignore','pipe','ignore']}).trim().replace(/\s+/g,' ');}
  catch {return 'unknown';}
}
export function fingerprint(spec,destination,version) {
  const {commit,scheme,autoIOS,command,artifact,appId,directory}=spec;
  return digest({commit,scheme,autoIOS,command,artifact,appId,directory,destination,version,arch:process.arch});
}
export function history(service,repository,commit,version) {
  if(!repository||!commit||version==='unknown')return [];
  return rows(service,repository).filter(n=>n.commit===commit && n.version===version)
    .map(({code,target,scheme,at,count,evidence})=>({code,target,scheme,at,count,evidence,hint:code==='installed'?hints[code]:diagnosis(code,evidence,target)}));
}
const safeName=value=>typeof value==='string'&&/^[\p{L}\p{N}_. +()-]{1,80}$/u.test(value)&&!/(?:password|token|secret|\.p12|[a-z0-9]{40})/i.test(value)?value:undefined;
function safeEvidence(e) {
  if(!e)return;
  const flags=['matched','missing','none','mismatch','unlocked','available','unknown','candidate','device_missing','not_found','built','failed','default',...Object.keys(hints)];
  const safe={entry:safeName(e.entry),configuration:safeName(e.configuration),sdk:safeName(e.sdk)};
  for(const key of ['pods','identity','profile','activeArchTrial'])if(flags.includes(e[key]))safe[key]=e[key];
  const archs=['arm64','arm64e','x86_64','i386','armv7'];
  const retain=(xs,valid)=>Array.isArray(xs)?[...new Set(xs.filter(x=>valid.includes(x)))]:undefined;
  for(const key of ['archs','excluded','podSimulatorExclusions'])safe[key]=retain(e[key],archs);
  if(e.truncated===true)safe.truncated=true;
  if(e.targets && typeof e.targets==='object') {
    safe.targets={};
    for(const key of ['simulator','iphone','designedForMobile'])
      if(typeof e.targets[key]==='boolean')safe.targets[key]=e.targets[key];
  }
  if(Array.isArray(e.sdks))safe.sdks=e.sdks.slice(0,24).map(item=>({name:safeName(item.name),
    linked:item.linked===true,unknown:item.unknown===true,
    checkedArch:archs.includes(item.checkedArch)?item.checkedArch:undefined,
    archs:retain(item.archs,archs),platforms:retain(item.platforms,['ios','simulator','mac','catalyst'])}));
  return safe;
}
export function rememberBuild(service,spec,target,version,code,scheme,evidence) {
  if(!spec.repository||!spec.commit||!Object.hasOwn(hints,code)||version==='unknown')return;
  const key=fingerprint(spec,target,version);
  const previous=rows(service,spec.repository);
  const prior=previous.find(n=>n.key===key);
  const list=previous.filter(n=>n.key!==key);
  const count=prior?.code===code ? prior.count+1 : 1;
  list.unshift({key,code,target,commit:spec.commit,version,scope:digest(service.team?.scope??null),scheme:safeName(scheme||spec.scheme)||'auto',evidence:safeEvidence(evidence),at:Date.now(),count});
  const path=file(service,spec.repository);
  const temp=path+'.'+randomUUID();
  try {
    writeFileSync(temp,JSON.stringify(list.slice(0,20)),{mode:0o600,flag:'wx'});
    renameSync(temp,path);
  } finally {rmSync(temp,{force:true});}
}
export function verifiedTrial(service,spec,target,version) {
  if(!spec.autoIOS||target!=='simulator'||version==='unknown')return false;
  const key=fingerprint(spec,target,version);
  return rows(service,spec.repository).some(n=>n.key===key&&n.code==='installed'&&
    n.evidence?.activeArchTrial==='built'&&Date.now()-n.at<86400000);
}
export function knownIssue(service,spec,target,version) {
  if(version==='unknown'||target!=='simulator')return;
  const key=fingerprint(spec,target,version);
  const note=rows(service,spec.repository).find(n=>n.key===key);
  if(!note||note.code!=='simulator_sdk'||Date.now()-note.at>86400000)return;
  return diagnosis(note.code,note.evidence,target);
}
