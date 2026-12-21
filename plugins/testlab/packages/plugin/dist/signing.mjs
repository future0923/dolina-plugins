import {X509Certificate} from 'node:crypto';
import {execFileSync} from 'node:child_process';

// Only count usable development identities for the requested team. Never
// export private keys, names or fingerprints to the agent or the history.
export function signingIdentity(team,exec=execFileSync) {
  if(!/^[A-Z0-9]{10}$/.test(team))return 'unknown';
  const scan=(...args)=>exec('/usr/bin/security',args,{encoding:'utf8',timeout:4000,maxBuffer:4194304,stdio:['ignore','pipe','ignore']});
  try {
    const usable=scan('find-identity','-v','-p','codesigning');
    for(const pem of scan('find-certificate','-a','-p').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)??[]) {
      const cert=new X509Certificate(pem);
      if(cert.subject.split('\n').includes('OU='+team) && /^CN=(Apple Development|iPhone Developer):/m.test(cert.subject)
        && usable.includes(cert.fingerprint.replaceAll(':','')))return 'available';
    }
    return 'missing';
  } catch {return 'unknown';}
}
export function signingHint(team) {
  const identity=signingIdentity(team);
  if(identity==='available')return '已找到该团队的开发签名身份，优先核对 App ID、设备和匹配该证书的开发描述文件。';
  if(identity==='missing')return '请在本机钥匙串确认开发证书和对应私钥，再检查描述文件。';
  return '请核对签名身份及开发描述文件。';
}

import {homedir} from 'node:os';
import {join} from 'node:path';
import {readdirSync} from 'node:fs';

// Read only the development profile fields needed for this destination.
// Never return profile contents, certificate names, team IDs or device IDs.
export function matchProfile(profile,team,app,device) {
  if(!profile.TeamIdentifier?.includes(team)||Date.parse(profile.ExpirationDate)<=Date.now()||
     !Number.isFinite(Date.parse(profile.ExpirationDate))||!profile.Entitlements?.['get-task-allow'])return;
  const id=profile.Entitlements['application-identifier']??'';
  const pattern=id.slice(id.indexOf('.')+1);
  if(!(pattern===app||pattern.endsWith('*')&&app.startsWith(pattern.slice(0,-1))))return;
  return profile.ProvisionedDevices?.includes(device)?'candidate':'device_missing';
}
export function profileStatus(team,app,device) {
  if(!/^[A-Z0-9]{10}$/.test(team)||!app)return 'unknown';
  let status='not_found',count=0;
  const deadline=Date.now()+4000;
  for(const sub of ['Developer/Xcode/UserData/Provisioning Profiles','MobileDevice/Provisioning Profiles']) {
    const dir=join(homedir(),'Library',sub);
    let files;
    try {files=readdirSync(dir,{withFileTypes:true});}catch(e){if(e.code!=='ENOENT')return 'unknown';continue;}
    for(const f of files) {
      if(!f.isFile()||!f.name.endsWith('.mobileprovision'))continue;
      if(++count>40||Date.now()>deadline)return 'unknown';
      try {
        const raw=execFileSync('/usr/bin/security',['cms','-D','-i',join(dir,f.name)],{timeout:1000,stdio:['ignore','pipe','ignore']});
        const xml=raw.toString('utf8');
        const value=key=>xml.match(new RegExp('<key>'+key+'</key>\\s*<(?:string|date)>([^<]*)<'))?.[1];
        const list=key=>[...(xml.match(new RegExp('<key>'+key+'</key>\\s*<array>([\\s\\S]*?)</array>'))?.[1]??'').matchAll(/<string>([^<]+)<\/string>/g)].map(m=>m[1]);
        const result=matchProfile({TeamIdentifier:list('TeamIdentifier'),ExpirationDate:value('ExpirationDate'),
          Entitlements:{'application-identifier':value('application-identifier'),'get-task-allow':/<key>get-task-allow<\/key>\s*<true\s*\/>/.test(xml)},
          ProvisionedDevices:list('ProvisionedDevices')},team,app,device);
        if(result==='candidate')return result;
        if(result&&status!=='unknown')status=result;
      }catch{status='unknown';}
    }
  }
  return status;
}
