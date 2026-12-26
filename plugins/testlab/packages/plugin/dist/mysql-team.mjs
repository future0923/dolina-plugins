// A project is either local or bound to one team project in one MySQL database.
// The binding belongs to the project. Accounts belong to the database.
import {basename,dirname,join} from 'node:path';
import {existsSync,lstatSync,mkdirSync,readdirSync,realpathSync,symlinkSync,unlinkSync} from 'node:fs';
import {hash} from './team-report.mjs';
import {readPrivate,writePrivate,openTeam,flowStates,markedFiles,suiteChanges} from './team.mjs';
import {readSuite} from './team-files.mjs';
import {prepareTeamDependencies} from './init.mjs';

const stateName='mysql.local.json';
const driver=()=>import('./mysql-driver.mjs');
const readState=paths=>{
  const state=readPrivate(join(paths.dir,stateName))?.value;
  // Earlier builds kept the team project inside the session.
  if (state && state.project===undefined && state.session?.project) {
    const {step,...rest}=state;
    return {...rest,project:state.session.project,local:state.local??basename(paths.project)};
  }
  return state;
};
const save=(paths,state)=>writePrivate(paths.dir,stateName,state);
const defaultDatabase='dolina_testlab';
function connection(paths,id) {
  if (!/^[a-f0-9]{64}$/.test(id ?? '')) throw Error('数据库连接标识无效');
  const db=readPrivate(join(paths.shared,'mysql-'+id+'.json'))?.value;
  if (!db) throw Error('未找到本机保存的团队连接，请重新连接');
  return db;
}
export function tlsMode({host}) {
  return ['127.0.0.1','::1','localhost'].includes(host)?'disabled':'verify_identity';
}
function dbConfig({host,port=3306,user,password}) {
  if (typeof host==='string') host=host.trim();
  if (typeof user==='string') user=user.trim();
  if (typeof port==='string') port=Number(port.trim()||3306);
  if (![host,user,password].every(v=>typeof v==='string' && v.length<=1024 && !v.includes('\0'))
    || !host || !user || !password || !Number.isInteger(port) || port<1 || port>65535 || !/^[\w.:-]+$/.test(host)) throw Error('请填写 MySQL 地址、用户和密码');
  return {host,port,user,password,database:'',tls:tlsMode({host})};
}
const label=db=>db.database && db.database!==defaultDatabase ? db.database : db.host;
const describe=(id,db)=>({connection:id,label:label(db),host:db.host,port:db.port,database:db.database,user:db.user});
function projectId(name) {
  const id=typeof name==='string' ? name.normalize('NFC').trim() : '';
  if (!id || [...id].length>64 || /\p{Cc}/u.test(id)) throw Error('团队项目名称需要 1 至 64 个字');
  return id;
}
export function mysqlIdentity(paths) {
  const state=readState(paths);
  if (!state?.session) return null;
  const {instance,actor}=state.session;
  return {mysql:true,url:'mysql://'+instance,team:'desktop',project:state.project,actor};
}
export async function mysqlRequest(paths,action,args,expected) {
  const state=readState(paths);
  if (!state?.session || expected && (expected.url!=='mysql://'+state.session.instance ||
      expected.actor!==state.session.actor || expected.project!==state.project)) throw Error('请先登录 Test Lab');
  return (await driver()).request(connection(paths,state.connection),{...state.session,project:state.project},action,args);
}
// Saved connections and which local projects use them, for the connect dialog.
function knownTeams(paths) {
  const root=dirname(paths.dir), used=new Map();
  for (const entry of existsSync(root) ? readdirSync(root,{withFileTypes:true}) : []) {
    if (!entry.isDirectory()) continue;
    try {
      const state=readPrivate(join(root,entry.name,stateName))?.value;
      if (state?.connection) used.set(state.connection,[...(used.get(state.connection)??[]),state.local].filter(Boolean));
    } catch {}
  }
  const teams=[];
  for (const [id,projects] of used) {
    try { teams.push({...describe(id,connection(paths,id)),usedBy:projects}); } catch {}
  }
  return teams.sort((a,b)=>a.label.localeCompare(b.label));
}
export async function guardTeam(service) {
  if (service.switching) throw Error('正在切换团队，请稍后重试');
  const initial=service.paths && readState(service.paths);
  if (!initial?.session) return;
  try { return await mysqlRequest(service.paths,'verify'); }
  catch(e) {
    if (e.message==='请先登录 Test Lab') {
      const state=readState(service.paths);
      // A late failed verification must not sign out a newer login.
      if (state?.session && state.session.token===initial.session?.token && !service.switching) {
        const {session,...rest}=state;
        save(service.paths,{...rest,actor:session.actor});
        if (!service.team?.busy) replace(service);
      }
    }
    throw e;
  }
}
// What changed in the newest team version, for the update prompt and the case list.
export async function teamOverview(service) {
  const team=service.team;
  const [head]=await team.browse('history');
  const current=team.current;
  const result={head:head ?? null,newer:[],creators:{}};
  const cases=await mysqlRequest(service.paths,'cases');
  const local=team.localSuite();
  // Creation is recorded per published case. A flow maps to its case id, a template file to its earliest case.
  const {createHash}=await import('node:crypto');
  const sha=text=>createHash('sha256').update(text).digest('hex');
  for (const flow of local.flows) {
    const found=cases.find(c=>c.id===sha(JSON.stringify([flowFileName,flow.id])));
    if (found) result.creators[flow.id]=found.creator;
  }
  for (const c of [...cases].sort((a,b)=>a.version-b.version)) result.creators['file:'+c.path]??=c.creator;
  if (head && head.version>current.version) {
    const theirs=(await team.get(head.version)).suite;
    const base=await team.baseSuite();
    const states=flowStates(base,theirs);
    const changed=theirs.flows.filter(f=>states.get(f.id)!=='published');
    result.newer=changed.map(f=>f.id);
    result.head={...head,what:changed.map(f=>f.title).slice(0,3)};
  }
  return result;
}
const flowFileName='testlab.flows.json';
export async function mysqlStatus(service) {
  const paths=service.paths;
  let state=readState(paths);
  const local=basename(paths.project);
  const teams=knownTeams(paths);
  if (!state?.connection) return {step:'local',project:local,teams};
  let db;
  try { db=describe(state.connection,connection(paths,state.connection)); }
  catch(e) { return {step:'local',project:local,teams,error:e.message}; }
  const bound={team:db,project:state.project,teams};
  let verified;
  if (state.session) {
    try { verified=await guardTeam(service); }
    catch(e) {
      if (e.message!=='请先登录 Test Lab') return {step:'offline',...bound,actor:state.session.actor,error:e.message};
      state=readState(paths);
    }
  }
  if (!state.session) return {step:'login',...bound,actor:state.actor};
  const current=service.team.status();
  let overview={head:null,newer:[],creators:{}};
  try { overview=await teamOverview(service); } catch(e) { current.issue??=e.message; }
  const base=await service.team.baseSuite().catch(()=>undefined);
  const mine=service.team.localSuite();
  const changes=base ? suiteChanges(base,mine) : [];
  const states=base ? flowStates(base,mine) : new Map();
  return {...current,...bound,step:'active',admin:verified?.admin===true,head:overview.head,newer:overview.newer,
    changes,unpublished:[...states.values()].filter(v=>v!=='published').length,conflicts:markedFiles(mine),
    preparing:service.teamPreparing??null};
}
function replace(service) {
  service.team?.close();
  service.team=openTeam(service.paths);
  service.latestFailure=null;
  service.workspaceInventory=null;
}
async function leave(service) {
  const state=readState(service.paths);
  if (state?.session) {
    try { await mysqlRequest(service.paths,'logout'); } catch { /* offline logout must still forget this project */ }
  }
  if (state) unlinkSync(join(service.paths.dir,stateName));
  replace(service);
}
// A fresh copy of an existing team project needs its reviewed dependencies.
function prepare(service) {
  const team=service.team;
  if (!team?.current.version || existsSync(join(team.directory,'node_modules'))) return;
  const digest=team.current.digest;
  service.teamPreparing={phase:'installing'};
  prepareTeamDependencies(team,digest)
    .then(()=>{service.teamPreparing=null;})
    .catch(e=>{service.teamPreparing={phase:'failed',error:e.message};})
    .finally(()=>service.changes?.emit?.('workspace'));
}
// A new team project starts from the tests already in this project.
function importLocal(service) {
  const team=service.team;
  if (team.current.version || existsSync(team.directory) && readdirSync(team.directory).length) return;
  let suite;
  try { suite=readSuite(service.localTests ?? service.tests); } catch { return; }
  const source=service.localTests ?? service.tests;
  team.use(suite);
  const modules=join(source,'node_modules');
  if (existsSync(modules) && !lstatSync(join(team.directory,'node_modules'),{throwIfNoEntry:false}))
    symlinkSync(realpathSync(modules),join(team.directory,'node_modules'),'junction');
}
export async function mysqlAction(service,input) {
  const {op}=input;
  const paths=service.paths;
  if (['local','login','update','publish'].includes(op) && (service.switching || service.active.size || service.waiting.size || service.team?.busy ||
      service.preparation && !['failed','cancelled','ready'].includes(service.preparation.phase)))
    throw Error('请等当前运行结束后再操作');
  service.switching=true;
  try {
    const state=readState(paths);
    if (op==='local') await leave(service);
    else if (op==='check') {
      // Verify a new or saved connection. Nothing is bound to the project yet.
      let db,id;
      if (input.connection) { id=input.connection; db=connection(paths,id); }
      else db=dbConfig(input);
      const {ready,database,projects}=await (await driver()).request(db,null,'check');
      db.database=database;
      id??=hash(JSON.stringify([db.host,db.port,db.user,db.database,db.password,db.tls]));
      writePrivate(paths.shared,'mysql-'+id+'.json',db);
      return {...describe(id,db),ready,projects,project:basename(paths.project)};
    } else if (op==='login') {
      const id=input.connection;
      const db=connection(paths,id);
      const project=projectId(input.project);
      if (state?.session) await leave(service);
      const result=await (await driver()).request(db,null,'login',{username:input.username,password:input.password});
      save(paths,{connection:id,project,local:basename(paths.project),session:result});
      replace(service);
      mkdirSync(dirname(service.team.directory),{recursive:true,mode:0o700});
      const [head]=await service.team.browse('history');
      if (head && !service.team.current.version && !(existsSync(service.team.directory) && readdirSync(service.team.directory).length)) {
        await service.team.checkout({version:head.version,digest:head.digest});
        prepare(service);
      } else if (!head) importLocal(service);
      mkdirSync(service.team.directory,{recursive:true,mode:0o700});
    } else if (!state?.session) throw Error('请先连接团队');
    else if (op==='members') return {members:await mysqlRequest(paths,'members')};
    else if (['createUser','resetPassword','removeUser'].includes(op)) {
      await mysqlRequest(paths,op,{username:input.username,password:input.password});
      return {members:await mysqlRequest(paths,'members')};
    } else if (op==='update') {
      await mysqlRequest(paths,'verify');
      await service.team.update();
    } else if (op==='publish') {
      await mysqlRequest(paths,'verify');
      if (input.note!==undefined && (typeof input.note!=='string' || input.note.length>200)) throw Error('说明最多 200 字');
      await service.team.update();
      const suite=readSuite(service.team.directory);
      const {suiteDigest}=await import('./team-files.mjs');
      try { await service.team.publish({base:service.team.current.version,digest:suiteDigest(suite),note:input.note?.trim()}); }
      catch(e) {
        if (e.message==='VERSION_CONFLICT') throw Error('同事刚刚发布了新版本，请再点一次发布');
        throw e;
      }
    } else throw Error('当前状态无法执行此操作，请刷新');
  } finally { service.switching=false; }
  return mysqlStatus(service);
}
