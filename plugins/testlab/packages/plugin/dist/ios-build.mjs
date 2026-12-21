import {basename,dirname,extname,join,relative} from 'node:path';
import {existsSync,readFileSync,readdirSync,statSync} from 'node:fs';
import {detectPlatforms} from './source-config.mjs';
import {schemesFor} from './xcode-tools.mjs';

export function selectScheme(schemes,build,chosen) {
  const name=chosen || basename(build,extname(build));
  if(schemes.includes(name))return name;
  if(!chosen && schemes.length===1)return schemes[0];
  throw Error('SCHEME_REQUIRED · 请指定要构建的 App Scheme：'+schemes.slice(0,40).join('、'));
}

export function buildFailure(text) {
  const lines=text.split('\n').filter(line=>/^(ld: |Undefined symbols| +".*referenced from:)|error: |None of the architectures/.test(line)
    && !line.includes('produced no further output'));
  const messages=[...new Set(lines.map(line=>line.trim().slice(0,400)))];
  const cause=(messages.length<=6?messages:[...messages.slice(0,3),...messages.slice(-3)]).join('\n');
  return cause || text.slice(-1400);
}

export async function iosPlan(root,spec,device,tool,run,inside,progress=()=>{}) {
  const build=detectPlatforms(root).ios?.build;
  if(!build)throw Error('IOS_PROJECT_MISSING · 此提交没有找到 Xcode 工程');
  const file=inside(root,build);
  const folder=dirname(file);
  const entry={entry:basename(file),pods:podStatus(folder),configuration:'Debug'};
  progress(entry);
  const {schemes,provider}=await schemesFor(file,tool,run);
  progress({...entry,provider,schemes:schemes.slice(0,40)});
  const scheme=selectScheme(schemes,build,spec.scheme);
  progress({...entry,provider,scheme});
  const args=[file.endsWith('.xcworkspace')?'-workspace':'-project',file,
    '-scheme',scheme,'-configuration','Debug','-destination',(spec.physical?'platform=iOS,id=':'platform=iOS Simulator,id=')+device,
    '-derivedDataPath',join(root,'.testlab-derived'),...(spec.physical?[]:['CODE_SIGNING_ALLOWED=NO'])];
  const settings=JSON.parse(await run('/usr/bin/xcodebuild',[...args,'-showBuildSettings','-json']));
  const applications=settings.filter(row=>row.buildSettings?.WRAPPER_EXTENSION==='app');
  const target=applications.length===1?applications[0]:applications.find(row=>row.target===scheme);
  const b=target?.buildSettings;
  if(!b?.PRODUCT_BUNDLE_IDENTIFIER || !b.FULL_PRODUCT_NAME || !b.TARGET_BUILD_DIR || b.PLATFORM_NAME!==(spec.physical?'iphoneos':'iphonesimulator'))
    throw Error('APP_TARGET_REQUIRED · 未能确定目标平台的 App 产物，请核对 Scheme 或配置 testlab.sources.json');
  // Xcode canonicalizes /private/tmp to /tmp and /private/var to /var.
  const alias=path=>path.replace(/^\/private\/(?=tmp\/|var\/)/,'/');
  const artifact=relative(alias(root),alias(join(b.TARGET_BUILD_DIR,b.FULL_PRODUCT_NAME)));
  if(artifact.startsWith('..'))throw Error('iOS 构建产物超出隔离目录');
  const evidence={...entry,scheme,sdk:b.PLATFORM_NAME,provider,
    archs:architectures(b.ARCHS),excluded:architectures(b.EXCLUDED_ARCHS)};
  // Keep settings and paths private to the isolated worker. These are
  // candidates for investigation, not proof that the linker selected them.
  const linked=new Set();
  for(const m of String(b.OTHER_LDFLAGS??'').matchAll(/(?:^|\s)(-l\s*|-(?:weak_)?framework\s+)["']?([\w.+-]+)/g))
    linked.add(m[1].startsWith('-l')?'lib'+m[2]+'.a':m[2]);
  try {
    const project=inside(root,relative(root,b.PROJECT_FILE_PATH??join(folder,scheme+'.xcodeproj'))+'/project.pbxproj');
    if(statSync(project).size<=8*1024*1024) {
      for(const m of readFileSync(project,'utf8').matchAll(/\/\* ([^/\n*]+)\.(a|framework) in Frameworks \*\//g))
        linked.add(m[1]+(m[2]==='a'?'.a':''));
    }
  } catch {} // A workspace may contain external or generated projects.
  return {linked,evidence,scheme,provider,artifact,appId:b.PRODUCT_BUNDLE_IDENTIFIER,team:b.DEVELOPMENT_TEAM,
    command:['/usr/bin/xcodebuild','-quiet',...args,'build']};
}


import {signingIdentity,profileStatus} from './signing.mjs';

export function podStatus(folder) {
  const lock=join(folder,'Podfile.lock'),manifest=join(folder,'Pods','Manifest.lock');
  if(!existsSync(lock))return existsSync(join(folder,'Podfile'))?'unlocked':'none';
  if(!existsSync(manifest))return 'missing';
  return readFileSync(lock).equals(readFileSync(manifest))?'matched':'mismatch';
}
const architectures=s=>String(s??'').split(/\s+/).filter(a=>/^(arm64e?|x86_64|i386|armv7)$/.test(a));
export function sdkPlatforms(text,arch) {
  const names={'2':'ios','7':'simulator','1':'mac','6':'catalyst',IOS:'ios',IOSSIMULATOR:'simulator',MACOS:'mac',MACCATALYST:'catalyst'};
  const found=new Set([...text.matchAll(/^\s*platform\s+(\w+)/gm)].map(m=>names[m[1].toUpperCase()]).filter(Boolean));
  if(arch && /^\s*cmd\s+LC_VERSION_MIN_IPHONEOS\b/m.test(text))
    found.add(['x86_64','i386'].includes(arch)?'simulator':'ios');
  return [...found];
}

export function eligibleTargets(text) {
  const rows=text.split(/Ineligible destinations/i)[0].split('\n').filter(line=>!/error\s*:/i.test(line));
  return {simulator:rows.some(line=>/platform:\s*iOS Simulator\b/.test(line)),
    iphone:rows.some(line=>/platform:\s*iOS\s*,/.test(line)),
    designedForMobile:rows.some(line=>/platform:\s*macOS\b/.test(line)&&/Designed for\s+\[?(?:iPad|iPhone)\b/i.test(line))};
}

async function inspectBinaries(root,run,message,spec,evidence) {
  const files=[],dirs=[root],excluded=new Set();
  const deadline=Date.now()+15000;
  let visited=0;
  while(dirs.length && visited++<6000 && Date.now()<deadline) {
    const dir=dirs.shift();
    let entries;
    try {entries=readdirSync(dir,{withFileTypes:true});}
    catch {evidence.truncated=true;continue;}
    for(const entry of entries) {
      const name=entry.name;
      if(name.startsWith('.')||entry.isSymbolicLink()||name==='node_modules')continue;
      const path=join(dir,name);
      if(entry.isDirectory())dirs.push(path);
      if(!entry.isFile())continue;
      if(name.endsWith('.a')||basename(dir)===name+'.framework') {
        const linked=!!spec.linked?.has(name);
        const score=Number(message.includes(name))*16+Number(linked)*8+Number(name.endsWith('.a'))*4
          +Number(!path.includes('.xcframework/'))*2+Number(path.includes('-simulator/')!==!!spec.physical);
        files.push({path,name,score,linked});
      }
      // Configuration files can belong to unrelated targets. Report them as
      // clues only, never treat these exclusions as resolved build settings.
      if(/\.debug\.xcconfig$/i.test(name) && path.includes('/Pods/Target Support Files/')) {
        try {
          if(statSync(path).size>262144)continue;
          for(const m of readFileSync(path,'utf8').matchAll(/^\s*EXCLUDED_ARCHS\[sdk=iphonesimulator\*\]\s*=\s*([^\n]+)/gm))
            for(const arch of architectures(m[1]))excluded.add(arch);
        }catch{evidence.truncated=true;}
      }
    }
  }
  if(excluded.size)evidence.podSimulatorExclusions=[...excluded];
  const sdk=[];
  files.sort((a,b)=>b.score-a.score);
  const arch=spec.physical?'arm64':evidence.archs?.length===1?evidence.archs[0]:process.arch==='x64'?'x86_64':'arm64';
  for(const {path,name,linked} of files) {
    if(sdk.length>=24 || Date.now()>=deadline)break;
    const item={name,linked,checkedArch:arch};
    sdk.push(item);
    try {
      item.archs=architectures(await run('/usr/bin/lipo',['-archs',path]));
      if(!item.archs.includes(arch))continue;
      item.platforms=sdkPlatforms(await run('/usr/bin/otool',['-arch',arch,'-l',path]),arch);
      if(!item.platforms.length)item.unknown=true;
    }catch{item.unknown=true;}
  }
  if(dirs.length||sdk.length<files.length)evidence.truncated=true;
  return sdk;
}

export async function investigate(root,spec,device,run,message) {
  const evidence={...spec.evidence};
  try {
    evidence.targets=eligibleTargets(await run('/usr/bin/xcodebuild',[...spec.command.slice(2,6),'-showdestinations']));
  }catch{evidence.targets='unknown';}
  try{evidence.sdks=await inspectBinaries(root,run,message,spec,evidence);}catch{evidence.sdks='unknown';}
  if(spec.physical || evidence.targets.iphone || evidence.targets.designedForMobile)
    evidence.identity=signingIdentity(spec.team);
  if(spec.physical)evidence.profile=profileStatus(spec.team,spec.appId,device);
  return evidence;
}

// A single command-line override inside the disposable snapshot. Never
// change project files, destinations, signing or the requested revision.
export function simulatorTrial(spec,message) {
  if(spec.physical||!spec.autoIOS||(!spec.useActiveArch&&!/EXCLUDED_ARCHS|None of the architectures/i.test(message)))return;
  return [...spec.command.slice(1,-1),'ONLY_ACTIVE_ARCH=YES','EXCLUDED_ARCHS=','build'];
}
