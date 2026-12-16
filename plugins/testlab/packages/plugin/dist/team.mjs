import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {readSuite, suiteDigest, materializeSuite, validateSuite} from './team-files.mjs';
import {hash, sharedReport} from './team-report.mjs';

const bindingFile='team.local.json';
const safeId = id => typeof id==='string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id);
const key = (c) => hash(JSON.stringify([c.url,c.team,c.project,c.actor]));
const target = c => c.url+'/v1/'+c.team+'/'+c.project;
const validNum = n => Number.isSafeInteger(n) && n>=0;
function config({url,team,project,actor,token}) {
  if (![team,project,actor].every(safeId) || typeof token!=='string'|| !/^[!-~]{32,1024}$/.test(token)) throw Error('团队配置无效');
  const u=URL.parse(url);
  if (!u || !(u.protocol==='https:' || (u.protocol==='http:' && u.hostname==='127.0.0.1')) ||
      u.pathname!=='/' || u.username || u.password || u.search || u.hash) throw Error('团队服务需 HTTPS，只有本机回环可用 HTTP');
  return {url:u.origin,team,project,actor,token};
}
function credentials(dir) {
  const file=join(dir,bindingFile);
  const s=lstatSync(file,{throwIfNoEntry:false});
  if (!s) return null;
  if (!s.isFile() || s.nlink!==1 || s.size>8192 || s.uid!==process.getuid() || s.mode & 0o077) throw Error('团队配置必须为私有文件');
  let input;
  try { input=JSON.parse(readFileSync(file,'utf8')); } catch { throw Error('团队配置损坏'); }
  return config(input);
}
// Bind explicitly from the CLI. Project files cannot set the sync origin or the credential.
export function bindTeam({dir,project},input,agent=false) {
  const c=config(input);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const original=credentials(dir);
  if (original && key(original)!==key(c)) throw Error('请先解除旧团队绑定，待同步记录将留在原目标');
  if (agent) {
    const file=join(project,'.testlab-team.json');
    const content=JSON.stringify({team:{url:target(c),actor:c.actor}})+'\n';
    if (!existsSync(file)) writeFileSync(file,content,{mode:0o600,flag:'wx'});
    else if (!lstatSync(file).isFile()||readFileSync(file,'utf8')!==content) throw Error('已有团队目标文件，请先核对');
  }
  const tmp=join(dir,randomUUID()+'.local.json');
  writeFileSync(tmp,JSON.stringify(c),{mode:0o600,flag:'wx'});
  renameSync(tmp,join(dir,bindingFile));
}

async function post(c,action,args) {
  let result, response;
  try {
    response=await fetch(target(c)+'/'+action,{method:'POST',redirect:'error',
      headers:{'content-type':'application/json',authorization:'Bearer '+c.token,'x-testlab-actor':c.actor},
      body:JSON.stringify(args),signal:AbortSignal.timeout(15000)});
    const chunks=[];
    let size=0;
    for await (const part of response.body) {
      if ((size+=part.length)>8388608) throw Error();
      chunks.push(part);
    }
    result=JSON.parse(Buffer.concat(chunks).toString());
  } catch { throw Error('TEAM_OFFLINE'); }
  if (!response.ok) throw Error(response.status>=500 ? 'TEAM_OFFLINE' :
    (/^[A-Z_]{2,48}$/.test(result?.error) ? result.error : 'TEAM_REJECTED'));
  return result;
}

export function openTeam(paths) {
  const c=credentials(paths.dir);
  return c ? new Team(paths,c) : null;
}
class Team {
  constructor(paths,c) {
    this.paths=paths;
    this.scope=key(c);
    this.root=join(paths.dir,'teams',this.scope);
    mkdirSync(this.root,{mode:0o700,recursive:true});
    this.root=realpathSync(this.root);
    this.db=new DatabaseSync(join(this.root,'local.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS working(id INTEGER PRIMARY KEY CHECK(id=1),folder TEXT,version INTEGER,digest TEXT);
      INSERT OR IGNORE INTO working VALUES(1,'draft',0,NULL);
      CREATE TABLE IF NOT EXISTS pending(id INTEGER PRIMARY KEY CHECK(id=1),request TEXT,base INTEGER,digest TEXT,body TEXT);
      CREATE TABLE IF NOT EXISTS sent(run TEXT PRIMARY KEY,revision INTEGER,digest TEXT);
      CREATE TABLE IF NOT EXISTS snapshots(version INTEGER PRIMARY KEY,digest TEXT,body TEXT);`);
  }
  auth() {
    const c=credentials(this.paths.dir);
    if (!c || key(c)!==this.scope) throw Error('团队绑定已更改，请重启项目服务');
    return c;
  }
  get current() {return this.db.prepare('SELECT * FROM working').get();}
  get directory() {return join(this.root,this.current.folder);}
  status() {
    const {version,digest}=this.current;
    const pending=this.db.prepare('SELECT base,digest FROM pending').get();
    let local,issue;
    try { local=readSuite(this.directory); } catch (e) {issue=e.message;}
    const {team,project,actor}=this.auth();
    return {team,project,actor,directory:this.directory,version,digest,localDigest:local && suiteDigest(local),
      files:local?.files.map(f=>f.path),flows:local?.flows,issue,pending,pendingReports:this.dirty.size,lastSyncError:this.error};
  }
  verifyTarget(environment,approval) {
    const c=this.auth();
    const file=join(this.paths.project,'.testlab-team.json');
    if (environment!=='team'||!approval||!lstatSync(file).isFile()) throw Error('缺少团队发布授权');
    const data=readFileSync(file);
    if (hash(data)!==approval || data.toString()!==JSON.stringify({team:{url:target(c),actor:c.actor}})+'\n') throw Error('团队目标与授权不符');
  }
  async browse(action,args={}) {
    if (!['get','history','readReport','reports'].includes(action)) throw Error('无效的团队操作');
    return post(this.auth(),action,args);
  }
  async get(version) {
    if (!validNum(version)||version===0) throw Error('请指定套件版本号');
    let row=this.db.prepare('SELECT * FROM snapshots WHERE version=?').get(version);
    if (!row) {
      const remote=await this.browse('get',{version});
      if (!remote || remote.version!==version) throw Error('版本不存在');
      const suite=validateSuite(remote.suite);
      if (suiteDigest(suite)!==remote.digest) throw Error('版本摘要不一致');
      row={version,digest:remote.digest,body:JSON.stringify(suite)};
      this.db.prepare('INSERT OR IGNORE INTO snapshots VALUES (?,?,?)').run(version,row.digest,row.body);
    }
    const suite=validateSuite(JSON.parse(row.body));
    if (suiteDigest(suite)!==row.digest) throw Error('缓存摘要不一致');
    return {version,digest:row.digest,suite};
  }
  async preview({version,file}) {
    const {digest,suite}=await this.get(version);
    const {files,flows}=suite;
    if (file!==undefined) {
      const found=files.find(f=>f.path===file);
      if (!found) throw Error('文件不在指定套件内');
      return {version,digest,...found};
    }
    return {version,digest,flows,files:files.map(f=>({path:f.path,sha256:hash(f.content)}))};
  }
  // Never overwrite a local draft. A checkout is a new private working tree.
  async checkout({version,digest}) {
    const remote=await this.get(version);
    if (digest!==remote.digest) throw Error('请先核对本次取回版本的摘要');
    return this.use(remote.suite,version,digest);
  }
  use(suite,version=0,digest=null) {
    this.auth();
    const folder=randomUUID();
    const previous=this.directory;
    materializeSuite(join(this.root,folder),suite);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT 1 FROM pending').get()) throw Error('先同步或保留冲突草稿再切换');
      if (this.directory!==previous) throw Error('当前副本已变化');
      this.db.prepare('UPDATE working SET folder=?,version=?,digest=?').run(folder,version,digest);
      this.db.exec('COMMIT');
    } catch(e) {this.db.exec('ROLLBACK');throw e;}
    return {version,digest,directory:this.directory,previous,dependenciesInstalled:false};
  }
  async publish({base,digest}) {
    const c=this.current;
    if (base!==c.version) throw Error('VERSION_CONFLICT');
    const suite=readSuite(this.directory);
    if (suiteDigest(suite)!==digest) throw Error('工作副本已变化，请重新核对');
    this.auth();
    const result=this.db.prepare(`INSERT OR IGNORE INTO pending SELECT 1,?,?,?,? FROM working
      WHERE version=? AND folder=?`).run(randomUUID(),base,digest,JSON.stringify(suite),base,c.folder);
    if (!result.changes) throw Error('工作副本已变化或有待同步版本');
    try {return await this.flushSuite();}
    catch(e) {
      if (e.message==='TEAM_OFFLINE') return {queued:true,base,digest};
      throw e;
    }
  }
  async flushSuite() {
    const row=this.db.prepare('SELECT * FROM pending').get();
    if (!row) return null;
    const {base,digest,request,body}=row;
    const ack=await post(this.auth(),'publish',{requestId:request,base,digest,suite:JSON.parse(body)});
    if (ack.digest!==digest||ack.version!==base+1) throw Error('发布回执与版本不匹配');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('DELETE FROM pending WHERE request=?').run(request).changes) {
        this.db.prepare('INSERT OR IGNORE INTO snapshots VALUES(?,?,?)').run(ack.version,digest,body);
        this.db.prepare('UPDATE working SET version=?,digest=?').run(ack.version,digest);
      }
      this.db.exec('COMMIT');
    } catch(e) {this.db.exec('ROLLBACK');throw e;}
    return ack;
  }
  keepConflict(digest) {
    const row=this.db.prepare('SELECT * FROM pending WHERE digest=?').get(digest);
    if (!row) throw Error('没有匹配的待同步草稿');
    const saved=join(this.root,'saved-'+randomUUID());
    materializeSuite(saved,JSON.parse(row.body));
    this.db.prepare('DELETE FROM pending WHERE request=?').run(row.request);
    return {saved};
  }
  capture(flow) {
    this.auth();
    const {version,digest}=this.current;
    const suite=readSuite(this.directory);
    const actual=suiteDigest(suite);
    return {suite,ref:{scope:this.scope,version:actual===digest ? version : null,digest:actual,flow}};
  }
  freeze(output,suite,tests) {
    const dir=join(output,'suite');
    mkdirSync(output,{recursive:true,mode:0o700});
    materializeSuite(dir,suite);
    symlinkSync(realpathSync(join(tests,'node_modules')),join(dir,'node_modules'),'dir');
    return dir;
  }
  // The terminal rows of the original run DB are the durable queue, including
  // after a crash between finish() and HTTP delivery. Never re-run Playwright.
  dirty = new Set();
  scan = false;
  async sendReports(runs) {
    // Reconcile once after startup/reconnect. Normal events touch only changed runs.
    if (this.scan) {
      const rows=runs.db.prepare(`SELECT id FROM runs WHERE ended IS NOT NULL
        AND json_extract(params,'$.team.scope')=? ORDER BY rowid`).all(this.scope);
      for (const row of rows) this.dirty.add(row.id);
      this.scan=false;
    }
    const local=runs.db.prepare(`SELECT params,
       1+(SELECT COUNT(*) FROM diagnoses WHERE run=r.id)
        +(SELECT COUNT(*) FROM artifacts WHERE run=r.id AND bytes IS NULL) AS revision
       FROM runs r WHERE r.id=? AND ended IS NOT NULL`);
    const seen=this.db.prepare('SELECT revision FROM sent WHERE run=?');
    let failure;
    for (const id of [...this.dirty]) {
      this.dirty.delete(id);
      const row=local.get(id);
      if (!row || seen.get(id)?.revision>=row.revision) continue;
      const binding=JSON.parse(row.params).team;
      if (binding?.scope!==this.scope) continue;
      try {
        const report=sharedReport(runs.report(id),binding);
        const digest=hash(JSON.stringify(report));
        const revision=row.revision;
        const ack=await post(this.auth(),'saveReport',{runId:id,revision,digest,report});
        if (ack.runId!==id||ack.revision!==revision||ack.digest!==digest) throw Error('报告回执不匹配');
        this.db.prepare(`INSERT INTO sent VALUES(?,?,?) ON CONFLICT(run)
          DO UPDATE SET revision=excluded.revision,digest=excluded.digest WHERE sent.revision<excluded.revision`).run(id,revision,digest);
      } catch(e) {
        this.dirty.add(id);
        if (['TEAM_OFFLINE','UNAUTHORIZED','FORBIDDEN'].includes(e.message)) throw e;
        failure=e;
      }
    }
    if (failure) throw failure;
  }
  async sync(runs,id) {
    if (runs && id) this.dirty.add(id);
    if (runs && !id) this.scan=true;
    if (this.busy) {this.again=true;return this.busy;}
    this.busy=(async()=>{
      do {
        this.again=false;
        let issue;
        try {await this.flushSuite();} catch(e) {issue=e;}
        if (runs) await this.sendReports(runs);
        if (issue) throw issue;
      } while(this.again);
      this.error=undefined;
      return {synced:true};
    })().catch(e=>{this.error=e.message;throw e;}).finally(()=>{this.busy=null;});
    return this.busy;
  }
  close() {this.db.close();}
}
