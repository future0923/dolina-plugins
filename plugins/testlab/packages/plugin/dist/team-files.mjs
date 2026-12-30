// Shared wire format for the Test Lab client and team service. Never import a
// suite, evaluate its config, run package scripts or follow dependency links.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const bytesLimit = 2 * 1024 * 1024;
const fileLimit = 512;
const flowFile = 'testlab.flows.json';
const folders = new Set(['tests', 'test', 'kit', 'rules', 'fixtures', 'helpers', 'pages', 'flows', 'support']);
const rootFiles = new Set(['package.json', 'tsconfig.json', 'testlab.environments.json', flowFile]);
const ignore = new Set(['node_modules', 'playwright-report', 'test-results', 'blob-report', 'artifacts',
  'coverage', 'dist', 'build', 'reports', 'output', 'package-lock.json', 'testlab.sources.json']);
const spec = /\.(?:spec|test)\.(?:[cm]?[jt]s|[jt]sx)$/;
const utf8 = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});
const control = /[\x00-\x1f\x7f]/;
const plain = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const only = (v, keys) => plain(v) && Object.keys(v).every(key => keys.includes(key));
const skip = name => name.startsWith('.') || ignore.has(name.toLowerCase()) || /^allure-/i.test(name);

function allowed(path) {
  if (!path.includes('/')) return rootFiles.has(path) || spec.test(path) || /^(playwright|testlab)\.config\.[cm]?[jt]s$/.test(path);
  if (path.toLowerCase().endsWith('/package.json')) return path === 'kit/package.json';
  return folders.has(path.split('/', 1)[0]) && /\.(?:[cm]?[jt]s|[jt]sx|json)$/.test(path);
}

function checkedPath(path) {
  if (typeof path !== 'string' || path.length > 240 || Buffer.byteLength(path) > 240) throw Error('套件文件路径无效');
  const parts = path.normalize('NFC').split('/');
  if (parts.length > 12 || parts.some(p => !/^[\p{L}\p{N}_@-][\p{L}\p{M}\p{N}_@. -]*$/u.test(p)
      || /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p) || skip(p))) {
    throw Error('套件文件路径无效');
  }
  const name = parts.join('/');
  if (!allowed(name)) throw Error('不在测试套件允许的文件范围内');
  if (/(?:^|[./_-])(?:credentials?|secrets?|passwords?|tokens?|storage[-_]?state|auth[-_]?state|private[-_]?key|cookies?|id_rsa)(?:[./_-]|$)/i.test(name)) {
    throw Error('不允许共享凭据或本机状态文件');
  }
  return name;
}

function flows(value) {
  if (!Array.isArray(value) || value.length > 128) throw Error('流程必须是长度不超过 128 的数组');
  const ids = new Set();
  return Array.from(value, flow => {
    if (!only(flow, ['id','title','projects','grep','repeat','retries','independentDevices','requiredChecks','requiredChecksByProject','special','restoreWrites'])) throw Error('流程字段无效');
    const {id,title,projects,grep,repeat,retries} = flow;
    if (typeof id !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(id) || id.includes('..') ||
        id in Object.prototype || id === 'prototype' || ids.has(id)) throw Error('流程 ID 无效或重复');
    ids.add(id);
    if (typeof title !== 'string' || !title.trim() || title.length > 128 || control.test(title)) throw Error('流程标题无效');
    if (!Array.isArray(projects) || !projects.length || projects.length > 16 || new Set(projects).size !== projects.length ||
        Array.from(projects).some(p => typeof p !== 'string' || !/^[\w.-]{1,64}$/.test(p))) throw Error('流程项目无效');
    if (Object.hasOwn(flow,'grep') && (typeof grep !== 'string' || grep.length > 512 || grep.includes('\0'))) throw Error('流程筛选无效');
    if (Object.hasOwn(flow,'repeat') && (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) ||
        Object.hasOwn(flow,'retries') && (!Number.isInteger(retries) || retries < 0 || retries > 10)) throw Error('流程运行次数无效');
    const checks=list=>Array.isArray(list)&&list.length>0&&list.length<=64&&new Set(list).size===list.length&&
      list.every(x=>typeof x==='string'&&x.trim()===x&&x.length>0&&x.length<=180&&!control.test(x));
    const {requiredChecks,requiredChecksByProject}=flow;
    if (requiredChecks!==undefined&&!checks(requiredChecks) ||
        requiredChecksByProject!==undefined&&(!only(requiredChecksByProject,projects)||
          !Object.values(requiredChecksByProject).every(checks))) throw Error('流程的验收项无效');
    if (Object.hasOwn(flow,'independentDevices') && typeof flow.independentDevices!=='boolean')
      throw Error('请明确设备与测试数据是否独立');
    for(const key of ['special','restoreWrites']){
      if(Object.hasOwn(flow,key)&&typeof flow[key]!=='boolean')throw Error('流程标记必须是布尔值');
    }
    if(flow.restoreWrites&&(!/^@[\w.-]+\$$/.test(grep)||retries||repeat>1||
        !projects.every(p=>p==='android'||p==='ios')))
      throw Error('恢复写入提示仅适用于单次、无重试、精确标签的移动用例');
    return {id,title,projects:[...projects],...(flow.independentDevices!==undefined && {independentDevices:flow.independentDevices}),...(requiredChecks&&{requiredChecks}),
      ...(flow.special===true&&{special:true}),...(flow.restoreWrites===true&&{restoreWrites:true}),
      ...(requiredChecksByProject&&{requiredChecksByProject}), ...(grep !== undefined && {grep}),
      ...(repeat !== undefined && {repeat}), ...(retries !== undefined && {retries})};
  });
}

// The template's only script is inert metadata here. Keep lifecycle hooks,
// external tarballs, git dependencies and arbitrary local paths out of the bundle.
function checkPackage(pkg) {
  const deps = ['dependencies','devDependencies','peerDependencies'];
  if (!only(pkg, ['name','version','type','private','scripts','exports',...deps]) ||
      Object.hasOwn(pkg,'scripts') && !isDeepStrictEqual(pkg.scripts,{}) && !isDeepStrictEqual(pkg.scripts,{test:'playwright test'}) ||
      Object.hasOwn(pkg,'exports') && !isDeepStrictEqual(pkg.exports,{'.':'./index.ts'})) throw Error('套件包配置或脚本不受支持');
  const packages = ['@playwright/test','playwright','agent-device','@dolina/testlab','typescript','@types/node'];
  for (const kind of deps) {
    if (!Object.hasOwn(pkg,kind)) continue;
    if (!only(pkg[kind],packages) || Object.entries(pkg[kind]).some(([name,v]) =>
      name === 'agent-device' ? v !== '0.22.4' : !(name === '@dolina/testlab' && v === 'file:./kit') && (typeof v !== 'string' || !/^[~^]?\d+\.\d+\.\d+$/.test(v)))) {
      throw Error('套件包依赖不受支持');
    }
  }
}

function checkData(value, depth = 0) {
  if (depth > 48) throw Error('套件 JSON 嵌套过深');
  if (typeof value === 'string') checkText(value);
  if (value && typeof value === 'object') for (const [key,inner] of Object.entries(value)) {
    if (/(?:password|passwd|token|secret|privatekey|authorization|apikey|accesskey|credential|cookie|storagestate|connectionstring|databaseurl)/i.test(key.replace(/[-_]/g,''))) {
      throw Error('套件含敏感配置，请改用本机环境变量');
    }
    checkData(inner, depth + 1);
  }
}

function checkText(text) {
  if (!text.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw Error('只允许 UTF-8 文本');
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:Bearer|Basic)\s+[\w.+/=~-]{8,}|(?:sk-|ghp_|github_pat_|AKIA)[\w-]{16,}/i.test(text)
      || /(?:password|passwd|token|secret|authorization|api[-_]?key|private[-_]?key|access[-_]?key|cookie|credential)["']?\s*[:=]\s*["'`][^"'\r\n`]+/i.test(text)
      || /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/"']+@|[?&](?:key|token|api[_-]?key|password|secret)=/i.test(text)
      || /(?:file:\/\/|\/(?:Users|home|private\/var)\/|[A-Za-z]:\\Users\\)/.test(text)) {
    throw Error('套件含疑似凭据或本机路径，请改用本机环境变量');
  }
}

// A shared probe declares a static path under the environment's existing base.
// Reject URL overrides, query strings and encoded or relative path segments.
export function validHealthPath(path) {
  return typeof path==='string' && path.length<=256 && /^\/[a-zA-Z0-9_.~-]+(?:\/[a-zA-Z0-9_.~-]+)*\/?$/.test(path)
    && !path.split('/').some(part=>part==='.'||part==='..');
}

function checkContent(path, content) {
  checkText(content);
  if (!path.endsWith('.json')) return;
  let data;
  try { data = JSON.parse(content.replace(/^\uFEFF/,'')); }
  catch { throw Error('套件 JSON 无效'); }
  checkData(data);
  if (path === flowFile) return flows(data);
  if (path === 'package.json' || path === 'kit/package.json') checkPackage(data);
  if (path === 'testlab.environments.json') {
    if (!plain(data) || Object.values(data).some(entry => {
      if (!only(entry,['baseURL','healthPath']) || typeof entry.baseURL !== 'string' || !URL.canParse(entry.baseURL)) return true;
      if (Object.hasOwn(entry,'healthPath') && !validHealthPath(entry.healthPath)) throw Error('健康检查需要环境内的静态路径');
      const url = new URL(entry.baseURL);
      return !['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash;
    })) throw Error('共享环境只允许不含凭据和查询参数的 HTTP 地址');
  }
}

function canonical(files) {
  if (!Array.isArray(files) || files.length > fileLimit) throw Error('套件文件数量无效');
  let size = 0, definitions = [];
  const paths = new Map();
  const list = Array.from(files, item => {
    if (!only(item,['path','content']) || typeof item.content !== 'string') throw Error('套件文件字段无效');
    const path = checkedPath(item.path);
    // Reserve directories too, so colliding files cannot depend on host casing.
    let prefix = '';
    for (const part of path.split('/')) {
      prefix = prefix ? prefix + '/' + part : part;
      const key = prefix.toLowerCase(), isDir = prefix !== path;
      if (paths.has(key) && (!isDir || paths.get(key) !== prefix)) throw Error('套件文件路径重复或冲突');
      paths.set(key,isDir ? prefix : null);
    }
    const {content} = item;
    size += Buffer.byteLength(content);
    if (size > bytesLimit) throw Error('套件内容超过 2 MiB');
    const parsed = checkContent(path,content);
    if (path === flowFile) definitions = parsed;
    return {path,content};
  });
  if (!list.some(f => spec.test(f.path) && f.content.trim())) {
    if (definitions.length) throw Error('已声明测试编排，套件中没有 .spec 或 .test 用例');
    throw Object.assign(Error('套件中没有 .spec 或 .test 用例'),{code:'NO_TEST_CASES'});
  }
  list.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return {files:list,flows:definitions};
}

export function validateSuite(suite) {
  if (!only(suite,['files','flows'])) throw Error('套件字段无效');
  const result = canonical(suite.files);
  if (!isDeepStrictEqual(result.flows,flows(suite.flows))) throw Error('套件流程与 testlab.flows.json 不符');
  return result;
}

export function suiteDigest(suite) {
  return createHash('sha256').update(JSON.stringify(validateSuite(suite))).digest('hex');
}

// Keep run.begin.sharedDigest compatible with existing run records. Files
// shared by the whole suite can affect even statically closed test imports.
export function sharedSuiteDigest(suite) {
  const shared=suite.files.filter(({path})=>path.startsWith('kit/')||/\.json$|\.config\.[cm]?[jt]s$/.test(path));
  return createHash('sha256').update(JSON.stringify(shared)).digest('hex');
}

// Darwin exposes /tmp and /var as aliases of private directories. Resolve
// those OS aliases only, rejecting symlinks anywhere else in the chosen path.
function localDirectory(dir) {
  if (typeof dir !== 'string' || !dir.trim()) throw Error('请选择测试目录');
  const path = resolve(dir);
  const expected = process.platform === 'darwin' ? path.replace(/^\/(tmp|var)(?=\/|$)/,'/private/$1') : path;
  if (realpathSync.native(path) !== expected || !lstatSync(expected).isDirectory()) throw Error('测试目录无效或含符号链接');
  return expected;
}

function readText(path, remaining) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw Error('套件仅支持普通文件');
    if (stat.size > remaining) throw Error('套件内容超过 2 MiB');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset);
      if (!n) break;
      offset += n;
    }
    if (offset !== stat.size || fstatSync(fd).mtimeMs !== stat.mtimeMs) throw Error('分享时套件文件发生了变化');
    try { return utf8.decode(bytes.subarray(0,offset)); }
    catch { throw Error('只允许 UTF-8 文本'); }
  } finally { closeSync(fd); }
}

export function readSuite(dir,{complete=false}={}) {
  const root = localDirectory(dir);
  const files = [];
  let remaining = bytesLimit, scanned = 0;
  function visit(folder, prefix, depth) {
    if (depth > 12 || realpathSync.native(folder) !== folder) throw Error('测试目录过深或含符号链接');
    const entries = opendirSync(folder);
    try {
      for (let entry; (entry = entries.readSync());) {
        if (++scanned > 4096) throw Error('测试目录项目过多');
        const name = entry.name;
        if (skip(name)) {
          if(complete&&name.startsWith('.')&&!['.git','.gitignore','.DS_Store'].includes(name))
            throw Error('REPAIR_INPUT · 请核对套件中的隐藏文件');
          continue;
        }
        const path = prefix + name;
        const descend = prefix ? entry.isDirectory() : folders.has(name);
        if (entry.isSymbolicLink() && (prefix || descend || allowed(path))) throw Error('套件不能包含符号链接');
        if (!descend && !allowed(path)) {
          if(complete){
            // Only expose a short, ordinary directory name, never a hidden
            // path, filename, file content or absolute project path.
            const folder=!prefix&&entry.isDirectory()&&/^[a-z][a-z_-]{0,40}$/i.test(name)?name:undefined;
            throw Object.assign(Error('REPAIR_INPUT · 测试套件中有无法隔离的输入文件'),{folder});
          }
          continue;
        }
        const source = join(folder, name);
        if (descend) {
          if (!entry.isDirectory()) throw Error('测试目录无效');
          visit(source, path + '/', depth + 1);
        } else {
          if (!entry.isFile() || files.length >= fileLimit) throw Error('套件文件类型或数量无效');
          checkedPath(path);
          const content = readText(source,remaining);
          remaining -= Buffer.byteLength(content);
          files.push({path,content});
        }
      }
    } finally { entries.closeSync(); }
  }
  visit(root,'',1);
  return canonical(files);
}

// Preflight never imports the project. Reuse the exact portable suite
// reader, rather than maintaining a second (drifting) path allow-list.
export function inspectInputs(dir){
  try {
    const suite=readSuite(dir,{complete:true});
    return {ready:true,files:suite.files.length};
  }catch(error){
    const folder=error.folder;
    return {ready:false,...(folder&&{folder}),
      next:'测试工程无法完整生成代码摘要'+(folder?'，不支持顶层目录 '+folder:'')+
        '。请核对目录、隐藏文件、链接和文件范围。离线验证脚本可放 support/，调整后复核导入和用例发现。不要删除用户文件。'};
  }
}

export function materializeSuite(dir, suite) {
  const {files} = validateSuite(suite);
  if (typeof dir !== 'string' || !dir.trim()) throw Error('请选择新的测试目录');
  const target = resolve(dir);
  const parent = localDirectory(dirname(target));
  const root = join(parent,basename(target));
  mkdirSync(root,{mode:0o700}); // Exclusive, outside cleanup: never remove a pre-existing target.
  try {
    const created = new Set();
    for (const {path,content} of files) {
      let folder = root;
      const parts = path.split('/');
      const name = parts.pop();
      for (const part of parts) {
        folder = join(folder,part);
        if (!created.has(folder)) {
          mkdirSync(folder,{mode:0o700});
          created.add(folder);
        }
        if (realpathSync.native(folder) !== folder) throw Error('目标目录含符号链接');
      }
      writeFileSync(join(folder,name),content,{flag:'wx',mode:0o600});
    }
  } catch (error) {
    rmSync(root,{recursive:true,force:true});
    throw error;
  }
}
