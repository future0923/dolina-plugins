import mysql from 'mysql2/promise';
import {getCACertificates} from 'node:tls';
import {parse} from '@babel/parser';
import {createHash, randomBytes, randomUUID, scrypt, timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {migrate, store} from './store.mjs';

const derive = promisify(scrypt);
const sha = text => createHash('sha256').update(text).digest('hex');
const invalid = () => Error('用户名或密码错误');
const expired = () => Error('请先登录 Test Lab');
const sql = [
  `CREATE TABLE IF NOT EXISTS testlab_users (
    username VARCHAR(64) PRIMARY KEY, salt CHAR(32) NOT NULL, password_hash CHAR(128) NOT NULL,
    is_admin TINYINT NOT NULL DEFAULT 0, first_login_at DATETIME NULL,
    created_by VARCHAR(64) NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
  `CREATE TABLE IF NOT EXISTS testlab_sessions (
    token_hash CHAR(64) PRIMARY KEY, username VARCHAR(64) NOT NULL,
    expires_at DATETIME NOT NULL, KEY(expires_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
  `CREATE TABLE IF NOT EXISTS testlab_cases (
    project_id VARCHAR(64) NOT NULL, case_id CHAR(64) NOT NULL, path VARCHAR(240) NOT NULL,
    title TEXT NOT NULL, created_by VARCHAR(64) NOT NULL, created_version BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY(project_id,case_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
  `CREATE TABLE IF NOT EXISTS testlab_instance (
    id INT PRIMARY KEY, instance_id CHAR(36) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
];

export function casesOf(suite) {
  // Named, reviewed entries are the stable business units even when the
  // underlying tests are generated dynamically. Keep creation attribution on rename.
  if (suite.flows?.length) return suite.flows.map(({id,title})=>({
    id:sha(JSON.stringify(['testlab.flows.json',id])),path:'testlab.flows.json',title
  }));
  const cases = new Map();
  for (const {path,content} of suite.files) {
    if (!/\.(spec|test)\.[cm]?[jt]sx?$/.test(path)) continue;
    const add = title => {
      const id = sha(JSON.stringify([path,title]));
      cases.set(id,{id,path,title});
    };
    const size = cases.size;
    // Parse declarations without evaluating any test code. Computed titles are grouped by file.
    function visit(node, parents) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {for (const child of node) visit(child,parents);return;}
      if (node.type === 'CallExpression') {
        let callee = node.callee;
        const parts = [];
        while (callee.type === 'MemberExpression' && !callee.computed) {
          parts.unshift(callee.property.name);
          callee = callee.object;
        }
        if (callee.name === 'test' || callee.name === 'it') {
          const first = node.arguments[0];
          const name = first?.type === 'StringLiteral' ? first.value :
            first?.type === 'TemplateLiteral' && !first.expressions.length ? first.quasis[0].value.cooked : null;
          if (parts[0] === 'describe' && name) parents = [...parents,name];
          else if (!parts.length || ['only','skip','fixme','fail'].includes(parts[0]) && node.arguments.length > 1)
            add([...parents,name || '动态用例 · '+path].join(' › '));
        }
      }
      for (const [key,child] of Object.entries(node)) if (!['loc','tokens','comments','extra'].includes(key)) visit(child,parents);
    }
    try { visit(parse(content,{sourceType:'unambiguous',plugins:['typescript',...(/x$/.test(path)?['jsx']:[])]}).program,[]); }
    catch { /* an unsupported syntax still has a visible source file */ }
    if (cases.size === size) add(path);
  }
  return [...cases.values()];
}

async function indexCases(db, ctx, suite, version) {
  const cases=casesOf(suite);
  const [previous]=await db.execute('SELECT case_id,created_by,created_version FROM testlab_cases WHERE project_id=?',[ctx.project]);
  const existing=new Map(previous.map(c=>[c.case_id,c]));
  await db.execute('DELETE FROM testlab_cases WHERE project_id=?',[ctx.project]);
  for (let i=0;i<cases.length;i+=100) {
    const batch=cases.slice(i,i+100);
    const rows=batch.flatMap(({id,path,title})=>{
      const prior=existing.get(id);
      return [ctx.project,id,path,title,prior?.created_by ?? ctx.actor,prior?.created_version ?? version];
    });
    await db.execute('INSERT INTO testlab_cases(project_id,case_id,path,title,created_by,created_version) VALUES '+
      batch.map(()=>'(?,?,?,?,?,?)').join(','),rows);
  }
}

function validName(name) {
  return typeof name==='string' && /^[\p{L}\p{N}_.-]{1,64}$/u.test(name);
}
async function passwordHash(password,salt) {
  if (typeof password!=='string' || password.length<8 || password.length>256) throw Error('密码须为 8 至 256 个字符');
  return derive(password,salt,64,{N:32768,r:8,p:3,maxmem:64*1024*1024});
}
async function addUser(db,name,password,actor,admin=false) {
  if (!validName(name)) throw Error('账号限 1 至 64 位文字、数字、点、下划线或短横线');
  const salt=randomBytes(16).toString('hex');
  const key=await passwordHash(password,salt);
  try {
    await db.execute('INSERT INTO testlab_users(username,salt,password_hash,is_admin,created_by) VALUES(?,?,?,?,?)',[name,salt,key.toString('hex'),admin?1:0,actor]);
  } catch(e) {
    if (e.code==='ER_DUP_ENTRY') throw Error('用户名已存在');
    throw e;
  }
}
async function instance(db) {
  try {
    const [[row]]=await db.query('SELECT instance_id FROM testlab_instance WHERE id=1');
    return row?.instance_id;
  } catch(e) { if (e.code!=='ER_NO_SUCH_TABLE') throw e; }
}
async function setPassword(db,name,password) {
  const salt=randomBytes(16).toString('hex');
  const key=await passwordHash(password,salt);
  const [result]=await db.execute('UPDATE testlab_users SET salt=?,password_hash=? WHERE username=?',[salt,key.toString('hex'),name]);
  if (!result.affectedRows) throw Error('成员不存在');
  await db.execute('DELETE FROM testlab_sessions WHERE username=?',[name]);
}
// Databases created by earlier builds lack the admin flag, first sign-in time
// and publish notes. Add them once per process; every step is repeatable.
const upgraded=new Set();
async function upgrade(pool,key) {
  if (upgraded.has(key)) return;
  const [rows]=await pool.query(`SELECT TABLE_NAME AS t,COLUMN_NAME AS c FROM information_schema.columns
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('testlab_users','testlab_suite_versions')`);
  const has=(t,c)=>rows.some(r=>r.t===t && r.c===c);
  const add=[
    ['testlab_users','is_admin','TINYINT NOT NULL DEFAULT 0'],
    ['testlab_users','first_login_at','DATETIME NULL'],
    ['testlab_suite_versions','note','VARCHAR(200) NULL'],
  ].filter(([t,c])=>rows.some(r=>r.t===t) && !has(t,c));
  for (const [t,c,type] of add) {
    try { await pool.query(`ALTER TABLE ${t} ADD COLUMN ${c} ${type}`); }
    catch(e) { if (e.code!=='ER_DUP_FIELDNAME') throw e; }
  }
  // The earliest account of an older team administers it, as the first sign-in does now.
  if (rows.some(r=>r.t==='testlab_users')) {
    const [[admin]]=await pool.query('SELECT 1 AS found FROM testlab_users WHERE is_admin=1 LIMIT 1');
    if (!admin) await pool.query('UPDATE testlab_users SET is_admin=1 ORDER BY created_at,username LIMIT 1');
  }
  upgraded.add(key);
}
async function teamProjects(pool) {
  try {
    const [rows]=await pool.query(`SELECT project_id AS id,current_version AS version FROM testlab_suite_heads
      WHERE team_id='desktop' ORDER BY project_id`);
    return rows.map(r=>({id:r.id,version:Number(r.version)}));
  } catch(e) { if (e.code==='ER_NO_SUCH_TABLE') return []; throw e; }
}
// An empty database becomes a team on the first sign-in. That account administers it.
async function initialize(pool,username,password) {
  if (await instance(pool)) throw Error('数据库已初始化，请登录');
  await migrate(pool,typeof TESTLAB_SCHEMA==='undefined'?undefined:TESTLAB_SCHEMA);
  for (const stmt of sql) await pool.query(stmt);
  const conn=await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute('INSERT INTO testlab_instance(id,instance_id) VALUES(1,?)',[randomUUID()]);
    await addUser(conn,username,password,username,true);
    await conn.commit();
  } catch(e) {await conn.rollback(); throw e;}
  finally {conn.release();}
}
async function login(pool,name,password) {
  if (!validName(name)) throw invalid();
  const [[row]]=await pool.execute('SELECT salt,password_hash FROM testlab_users WHERE username=?',[name]);
  const actual=await passwordHash(password,row?.salt ?? '0'.repeat(32));
  if (!row || !timingSafeEqual(actual,Buffer.from(row.password_hash,'hex'))) throw invalid();
  await pool.execute('UPDATE testlab_users SET first_login_at=UTC_TIMESTAMP() WHERE username=? AND first_login_at IS NULL',[name]);
  const token=randomBytes(32).toString('hex');
  await pool.query('DELETE FROM testlab_sessions WHERE expires_at<=UTC_TIMESTAMP()');
  await pool.execute('INSERT INTO testlab_sessions VALUES(?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 7 DAY))',[sha(token),name]);
  return {actor:name,token};
}

let trust;
function sslOptions(mode) {
  if (mode==='disabled') return undefined;
  if (mode==='required') return {minVersion:'TLSv1.2',rejectUnauthorized:false,verifyIdentity:false};
  if (mode!=='verify_ca' && mode!=='verify_identity') throw Error('无效的 MySQL TLS 模式');
  trust ??= [...new Set([...getCACertificates('default'),...getCACertificates('system')])];
  return {minVersion:'TLSv1.2',ca:trust,rejectUnauthorized:true,verifyIdentity:mode==='verify_identity'};
}

export async function request(config, session, action, args={}) {
  const {host,port,user,password}=config;
  const useDefault=action==='check' && !config.database;
  const database=useDefault?'dolina_testlab':config.database;
  const loopback=['127.0.0.1','::1','localhost'].includes(host);
  const options={
    host,port,user,password,database,charset:'utf8mb4_bin',supportBigNumbers:true,bigNumberStrings:true,
    connectionLimit:2,connectTimeout:5000,multipleStatements:false,flags:['-LOCAL_FILES'],
    // MySQL 8's initial caching_sha2_password handshake on the local loopback.
    allowPublicKeyRetrieval:loopback,
    ssl:sslOptions(config.tls===undefined?(loopback?'disabled':'verify_identity'):config.tls)
  };
  const pool=mysql.createPool(options);
  try {
    if (action==='check') {
      // Existing databases must work with ordinary accounts that lack CREATE.
      try { const ready=!!await instance(pool); return {ready,database,projects:ready?await teamProjects(pool):[]}; }
      catch(e) {
        if (!useDefault || e.code!=='ER_BAD_DB_ERROR') throw e;
      }
      const server=await mysql.createConnection({...options,database:undefined});
      try {
        await server.query('CREATE DATABASE IF NOT EXISTS dolina_testlab CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
      } finally { await server.end(); }
      return {ready:!!await instance(pool),database,projects:[]};
    }
    if (action==='login' && !await instance(pool)) await initialize(pool,args.username,args.password);
    const id=await instance(pool);
    if (!id) throw Error('数据库还没有团队，请重新连接');
    await upgrade(pool,id);
    if (action==='login') return {instance:id,...await login(pool,args.username,args.password)};
    if (!session || id!==session.instance) throw expired();
    const [[row]]=await pool.execute(`SELECT s.username,u.is_admin FROM testlab_sessions s JOIN testlab_users u ON u.username=s.username
      WHERE s.token_hash=? AND s.expires_at>UTC_TIMESTAMP()`,[sha(session.token)]);
    if (!row || row.username!==session.actor) throw expired();
    const ctx={team:'desktop',project:session.project,actor:row.username};
    const admin=row.is_admin==1;
    const db=store(pool,indexCases);
    const manage=()=>{ if (!admin) throw Error('只有管理员能管理成员'); };
    switch (action) {
      case 'verify': return {admin};
      case 'logout': await pool.execute('DELETE FROM testlab_sessions WHERE token_hash=?',[sha(session.token)]); return true;
      case 'createUser': manage(); await addUser(pool,args.username,args.password,ctx.actor); return true;
      case 'resetPassword':
        manage();
        if (args.username===ctx.actor) throw Error('不能重置自己的密码');
        await setPassword(pool,args.username,args.password); return true;
      case 'removeUser': {
        manage();
        if (args.username===ctx.actor) throw Error('不能移除自己');
        const [result]=await pool.execute('DELETE FROM testlab_users WHERE username=? AND is_admin=0',[args.username]);
        if (!result.affectedRows) throw Error('成员不存在或是管理员');
        await pool.execute('DELETE FROM testlab_sessions WHERE username=?',[args.username]);
        return true;
      }
      case 'members':
        manage();
        return (await pool.query(`SELECT username,is_admin,DATE_FORMAT(first_login_at,'%Y-%m-%dT%H:%i:%sZ') AS first_login
          FROM testlab_users ORDER BY is_admin DESC,created_at,username`))[0]
          .map(r=>({name:r.username,admin:r.is_admin==1,firstLogin:r.first_login??null}));
      case 'projects': return teamProjects(pool);
      case 'cases': return (await pool.execute(`SELECT case_id AS id,path,title,created_by AS creator,created_version AS version
        FROM testlab_cases WHERE project_id=? ORDER BY path,title`,[ctx.project]))[0];
      case 'history': case 'reports': return await db[action](ctx,args.before);
      case 'get': return await db.get(ctx,args.version);
      case 'readReport': return await db.readReport(ctx,args.runId);
      case 'publish': case 'saveReport': return await db[action](ctx,args);
      default: throw Error('未知团队操作');
    }
  } catch(e) {
    if (e.code==='HANDSHAKE_NO_SSL_SUPPORT') throw Error('MySQL 服务未启用 TLS，请联系管理员开启加密连接');
    if (e.code==='HANDSHAKE_SSL_ERROR') {
      if (/altname|does not match|IP address mismatch/i.test(e.message))
        throw Error('MySQL 证书与主机名或 IP 不匹配，请填写证书中的主机名');
      if (/expired|not yet valid/i.test(e.message)) throw Error('MySQL 证书不在有效期内，请检查系统时间和证书');
      if (/self.signed|unable to verify|unable to get|certificate chain/i.test(e.message))
        throw Error('MySQL 证书不受信任，请在这台电脑安装团队数据库的 CA 证书');
      throw Error('MySQL 的 TLS 握手失败，请检查服务器证书和 TLS 版本');
    }
    if (e.code==='PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') throw Error('此 MySQL 账号需要安全连接，请启用 TLS');
    if (e.code==='ER_ACCESS_DENIED_ERROR') throw Error('MySQL 用户名或密码错误');
    if (useDefault && e.code==='ER_DBACCESS_DENIED_ERROR')
      throw Error('无法访问或创建 dolina_testlab。请联系管理员建库并授权，或填写已有的专用库名');
    if (e.code==='ER_BAD_DB_ERROR') throw Error('数据库不存在，请先创建专用库');
    if (e.code==='ER_TABLEACCESS_DENIED_ERROR'||e.code==='ER_DBACCESS_DENIED_ERROR') throw Error('MySQL 账号权限不足');
    if (e.code==='ER_DUP_ENTRY') throw Error('数据库已初始化，请重新连接');
    if (e.code) {
      const code=String(e.code).replace(/[^A-Z0-9_]/g,'').slice(0,50);
      throw Object.assign(Error('MySQL 连接或操作失败 · '+code),{mysqlCode:code});
    }
    throw e;
  } finally {await pool.end();}
}
