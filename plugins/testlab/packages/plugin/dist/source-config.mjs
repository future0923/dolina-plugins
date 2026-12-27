import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync, readdirSync, readFileSync, realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, join, relative, resolve, sep} from 'node:path';
import manifest from '../dolina-plugin.json' with {type: 'json'};

export const configNames = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map(ext => 'playwright.config.' + ext);
const workspace = manifest.contributes.tools.testlab.http_request.target;
const ignoredEntries = new Set(['.git', '.testlab-init', '.DS_Store']);
export const platformLabels = {ios: 'iOS', android: 'Android'};

// A project can select its own suite. A broken selection must never silently
// switch to another suite, including one with an identically named environment.
export function configuredDirectory(project) {
  const {file,key} = workspace.directoryConfig;
  const marker = join(project,file);
  const info = lstatSync(marker,{throwIfNoEntry:false});
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink() || info.size > 65536 || info.nlink !== 1)
    throw Error('INVALID_TEST_WORKSPACE · 请检查项目根目录的 ' + file);
  let path;
  try { path = JSON.parse(readFileSync(marker,'utf8'))?.[key]; } catch {}
  const invalid = () => Error('INVALID_TEST_WORKSPACE · ' + file + ' 中的 ' + key + ' 需要指向项目内已有的测试目录');
  if (typeof path !== 'string' || [...path].length > 4096) throw invalid();
  let dir = realpathSync(project);
  for (const part of path.split('/')) {
    const stem = part.split('.')[0].trimEnd();
    if (!part || part.trim() !== part || [...part].length > 255 || part.endsWith('.') ||
        /^\.git$/i.test(part) || /[\p{Cc}\u2028-\u202e\u2066-\u2069\\:<>"|?*]/u.test(part) ||
        /^(?:con|aux|nul|prn|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/i.test(stem)) throw invalid();
    dir = join(dir,part);
    const entry = lstatSync(dir,{throwIfNoEntry:false});
    if (!entry?.isDirectory() || entry.isSymbolicLink() || realpathSync(dir) !== dir) throw invalid();
  }
  return dir;
}

export function testsDirectory(project) {
  const selected = configuredDirectory(project);
  if (selected) return selected;
  if (configNames.some(name => existsSync(join(project, name)))) return project;
  const nested = join(project, workspace.subdirectory);
  if (existsSync(nested)) return nested;
  let entries = [];
  try { entries = readdirSync(project); } catch {}
  return entries.some(name => !ignoredEntries.has(name)) ? nested : project;
}

function apps(project) {
  const file = join(project, 'testlab.sources.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).apps ?? {} : {};
}

function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], {
    encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

function gitRoot(directory) {
  try {
    return realpathSync(git(directory, 'rev-parse', '--show-toplevel'));
  } catch {
    return null;
  }
}

function optionalRef(repository, ...args) {
  try { return git(repository, ...args); } catch { return null; }
}

const skippedFolders = new Set(['node_modules', 'Pods', 'build', 'DerivedData', 'Carthage', 'vendor', workspace.subdirectory]);
const serviceMarkers = ['package.json', 'go.mod', 'pom.xml', 'pyproject.toml', 'requirements.txt', 'Cargo.toml'];

function folders(directory) {
  try {
    return readdirSync(directory, {withFileTypes: true}).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch {
    return [];
  }
}

// Only inspect local configuration. Never evaluate a project's Gradle scripts.
function gradleText(file) {
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size <= 1024 * 1024) return readFileSync(file, 'utf8');
  } catch {}
  return '';
}

const appPlugin = 'com.android.application';
const accessor = key => key.replace(/[-_.]+/g, '.');

// Read just the plugin declarations in the default Gradle version catalog.
// An explicit library alias takes precedence over naming conventions.
function pluginIds(root) {
  const ids = new Map();
  const dir = join(root, 'gradle');
  try { if (!lstatSync(dir).isDirectory()) return ids; } catch { return ids; }
  const catalog = gradleText(join(dir, 'libs.versions.toml'));
  let plugins = false;
  for (const raw of catalog.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    if (line.startsWith('[')) {
      plugins = /^\[\s*plugins\s*\]$/.test(line);
      continue;
    }
    if (!plugins) continue;
    const entry = /^["']?([\w.-]+)["']?\s*=\s*(.*)$/.exec(line);
    if (!entry) continue;
    const [,key,value] = entry;
    const id = /(?:^|[,{]\s*id\s*=\s*)["']([^"':]+)(?::[^"']+)?["']/.exec(value)?.[1];
    ids.set(accessor(key), id);
  }
  return ids;
}

function androidApplication(folder, ids) {
  const file = ['build.gradle.kts', 'build.gradle'].map(name => join(folder, name)).find(existsSync);
  if (!file) return false;
  const script = gradleText(file).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
  // Kotlin and Groovy plugin declarations, including the legacy apply syntax.
  const declarations = /(?:^|[;{\n])\s*(?:(?:id\s*(?:\(\s*)?|apply\s+plugin\s*:\s*)["']([^"']+)["'][ \t]*\)?|alias\s*\(\s*libs\.plugins\.([\w.]+)\s*\))([^;}\n]*)/g;
  for (const [,id,key,tail] of script.matchAll(declarations)) {
    if (/\bapply\s*(?:\(\s*)?false\b/.test(tail)) continue;
    if (id === appPlugin) return true;
    if (key && (ids.has(key) ? ids.get(key) === appPlugin : /^(?:android\.application|androidApplication)$/.test(key))) return true;
  }
  return false;
}

// Finds the Xcode and Gradle app projects within two levels of a checkout.
export function detectPlatforms(repository) {
  const found = {};
  let level = [repository];
  for (let depth = 0; depth < 3 && level.length; depth++) {
    const next = [];
    for (const directory of level) {
      const names = folders(directory).filter(name => !existsSync(join(directory, name, '.git')));
      const xcode = names.find(name => name.endsWith('.xcworkspace')) ?? names.find(name => name.endsWith('.xcodeproj'));
      if (!found.ios && xcode) found.ios = {build: relative(repository, join(directory, xcode))};
      if (!found.android && ['settings.gradle', 'settings.gradle.kts'].some(name => existsSync(join(directory, name)))) {
        const ids = pluginIds(directory);
        const module = names.sort((a, b) => Number(b === 'app') - Number(a === 'app')).map(name => join(directory, name)).find(folder => androidApplication(folder, ids));
        if (module) found.android = {build: relative(repository, module)};
      }
      if (depth === 0 && serviceMarkers.some(name => existsSync(join(directory, name)))) found.service = true;
      next.push(...names.filter(name => !name.startsWith('.') && !skippedFolders.has(name) && !/\.(xcodeproj|xcworkspace)$/.test(name))
        .map(name => join(directory, name)));
    }
    level = next;
  }
  if (found.ios || found.android) delete found.service;
  return found;
}

// Resolve exact branch refs without fetching or changing the checkout.
// Remember the ref, not today's tip. A queued run freezes the tip separately.
export function targetRef(repository, branch) {
  if (typeof branch !== 'string' || !/^[\p{L}\p{N}_./+-]{1,180}$/u.test(branch) ||
      branch.startsWith('-') || branch.endsWith('/HEAD')) throw Error('请提供有效的测试分支');
  try { git(repository, 'check-ref-format', 'refs/heads/' + branch); }
  catch { throw Error('无效的测试分支'); }
  const refs = git(repository,'for-each-ref','--format=%(refname)','refs/heads/','refs/remotes/').split('\n');
  const exact = branch.startsWith('refs/') ? [branch] : ['refs/heads/'+branch,'refs/remotes/'+branch];
  let ref = exact.find(x => refs.includes(x));
  if (!ref && !branch.startsWith('refs/')) {
    const matches = refs.filter(x => x.startsWith('refs/remotes/') && x.split('/').slice(3).join('/') === branch);
    if (matches.length > 1) throw Error('多个远端存在同名分支，请指定远端和分支名');
    ref = matches[0];
  }
  if (!ref) throw Error('本地没有该分支或远端跟踪记录，请核对后再设置');
  commitOf(repository,ref);
  return ref;
}

function resolveTarget(saved, repository) {
  if (!saved) return;
  if (saved.repository !== repository) return {...saved, issue:'源码目录已变化，请重新指定测试分支'};
  try {
    return {...saved, commit:commitOf(repository,saved.ref)};
  } catch {
    return {...saved, issue:'测试分支不可用，请核对分支或恢复跟随本地'};
  }
}

export function platformRepository(info, platform) {
  if (info.pending.some(entry => entry.platform === platform)) throw Error('请先选择该平台的源码目录');
  const source = info.platforms[platform];
  if (source) return source.repository;
  const repo = info.sourceRepository.repository;
  if (repo && detectPlatforms(repo)[platform]) return repo;
}

function gitSummary(directory) {
  const repository = gitRoot(directory);
  if (!repository) return null;
  return {
    repository,
    branch: optionalRef(repository, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
    head: optionalRef(repository, 'rev-parse', '--verify', 'HEAD'),
    ...gitRefs(repository),
  };
}

const short = commit => commit ? commit.slice(0, 7) : '无提交';
const tilde = path => path === homedir() || path.startsWith(homedir() + sep) ? '~' + path.slice(homedir().length) : path;
const gitLine = summary => summary.repository ? `${summary.branch ?? '分离的 HEAD'} · \`${short(summary.head)}\`` : '不是 Git 仓库';
const buildLine = platforms => Object.keys(platformLabels).filter(id => platforms[id])
  .map(id => `${platformLabels[id]} \`${platforms[id].build}\``).join(' · ');

const targetNote = '测试分支按项目和平台记住，本地分支不变';
const targetLine = target => `测试 ${target.branch} · ${target.issue || '`' + short(target.commit) + '`'}`;
function gitDetail(summary, used, targets) {
  const lines = used.filter(id => targets[id]).map(id =>
    (used.length > 1 ? platformLabels[id] + ' ' : '') + targetLine(targets[id]));
  return lines.length ? [...lines, '本地 ' + gitLine(summary)].join('\n') : gitLine(summary);
}

function localSuite(project, tests) {
  if (tests === project) return;
  const standard = tests === join(project,workspace.subdirectory);
  const root = standard ? project : realpathSync(project);
  const path = relative(root,tests);
  if (!path || path === '..' || path.startsWith('..' + sep) || resolve(root,path) !== tests) return;
  if (!standard && configuredDirectory(root) !== tests) return;
  return '`' + path.split(sep).join('/').replaceAll('`','\\`') + '/`';
}

function singleCard(name, tests, project, summary, platforms, split, targets) {
  const waiting = split && !summary;
  const suite = localSuite(project,tests);
  const rows = [{label: '测试代码', text: tests === project ? '整个项目' : !suite ? '团队工作副本' : existsSync(tests) ? suite : suite + ' · 第一次写用例时新建'}];
  if (waiting) {
    rows.push({label: '业务源码', text: '这个项目只有测试代码，没找到 iOS 或 Android 工程'});
  } else {
    rows.push({label: '业务源码', text: split ? `\`${tilde(summary.repository)}\`` : '同一个仓库'});
    for (const [id,target] of Object.entries(targets)) rows.push({label:platformLabels[id], text:targetLine(target)});
    rows.push({label: Object.keys(targets).length ? '本地' : 'Git', text: summary.repository ? `${gitLine(summary)} · ${summary.tags.length}${summary.tagsTruncated ? '+' : ''} 个标签` : gitLine(summary)});
    rows.push({label: '构建', text: buildLine(platforms) || '没找到 iOS 或 Android 工程'});
  }
  return {
    title: `项目 · ${name}`,
    status: waiting ? {text: '缺业务源码', tone: 'pending'} : {text: '已记住', tone: 'done'},
    rows,
    note: waiting ? '只问这一次，按项目记住' : Object.keys(targets).length ? targetNote : `${name} 的新对话直接沿用`,
    ...(split && {action: {kind: 'pickDirectory', label: waiting ? '选择源码目录…' : '换目录…', primary: waiting, tool: 'source_bind', arguments: {}}}),
  };
}

function directoriesCard(name, tests, project, directories, pending, targets) {
  const waiting = pending[0];
  const dirs = directories.map(entry => {
    const used = Object.keys(platformLabels).filter(id => entry.used.includes(id));
    const offered = waiting && entry.found[waiting.platform];
    if (offered) used.push(waiting.platform);
    const roles = used.map(id => `${platformLabels[id]} · \`${entry.found[id].build}\``);
    if (entry.directory === project) {
      const suite = localSuite(project,tests);
      roles.unshift(tests === project ? '主目录 · 测试代码' : suite ? '主目录 · 测试代码 ' + suite : '主目录');
    }
    const unused = !roles.length && (entry.found.ios || entry.found.android) && !offered;
    const role = roles.join(' · ') || (entry.found.service && !unused ? '接口服务' : '不参与构建');
    return {
      name: entry.name,
      role,
      detail: gitDetail(entry.summary,entry.used,targets),
      muted: !!unused,
      ...(offered && {action: {kind: 'call', label: `用于 ${platformLabels[waiting.platform]}`, tool: 'source_bind',
        arguments: {platform: waiting.platform, directory: entry.directory}}}),
    };
  });
  const none = directories.every(entry => !entry.found.ios && !entry.found.android);
  return {
    title: `项目 · ${name} · ${directories.length} 个目录`,
    status: waiting ? {text: `${platformLabels[waiting.platform]} 有 ${waiting.candidates.length} 个工程`, tone: 'pending'}
      : {text: '已记住', tone: 'done'},
    dirs,
    note: waiting ? '选一次，按项目记住' : Object.keys(targets).length ? targetNote : `按 ${name} 的目录记住，目录有增减时重新识别`,
    ...(none && {action: {kind: 'pickDirectory', label: '选择源码目录…', primary: true, tool: 'source_bind', arguments: {}}}),
  };
}

// What Test Lab found in the conversation's project and which checkout builds each platform.
export function inspectProject({root, name, dirs}, binding, picks, tests = testsDirectory(root), saved = {}) {
  const title = name || basename(root);
  const directories = [];
  const seen = new Set();
  for (const path of [root, ...(dirs ?? [])]) {
    let directory;
    try { directory = realpathSync(path); } catch { continue; }
    const checkout = gitRoot(directory) ?? directory;
    if (seen.has(checkout)) continue;
    seen.add(checkout);
    const summary = gitSummary(checkout) ?? {repository: null};
    directories.push({directory, name: basename(directory), summary, found: detectPlatforms(checkout), used: []});
  }
  if (!directories.length) throw Error('项目目录不可用');
  const platforms = {};
  const pending = [];
  for (const platform of Object.keys(platformLabels)) {
    const candidates = directories.filter(entry => entry.found[platform]);
    const picked = candidates.find(entry => entry.directory === picks[platform]);
    const chosen = picked ?? (candidates.length === 1 ? candidates[0] : null);
    if (chosen) {
      chosen.used.push(platform);
      platforms[platform] = {directory: chosen.directory, repository: chosen.summary.repository, build: chosen.found[platform].build};
    } else if (candidates.length > 1) {
      pending.push({platform, candidates: candidates.map(entry => entry.directory)});
    }
  }
  const sources = inspectSources(root, binding, tests);
  // Keep the platform result explicit so an Agent cannot mistake the
  // conversation root for the whole project. A project may contain a backend
  // checkout at its root and mobile checkouts in extra directories.
  const platformStatus = Object.fromEntries(Object.keys(platformLabels).map(platform => {
    const candidates = directories.filter(entry => entry.found[platform]);
    return [platform, {
      status: platforms[platform] ? 'found' : candidates.length > 1 ? 'ambiguous' : 'missing',
      directories: candidates.map(entry => entry.directory),
      ...(platforms[platform] && {selected: platforms[platform].directory}),
    }];
  }));
  const targets = {};
  for (const platform of Object.keys(platformLabels)) {
    if (!saved[platform]) continue;
    const repository = pending.some(entry => entry.platform === platform) ? null :
      platformRepository({pending,platforms,...sources},platform);
    targets[platform] = resolveTarget(saved[platform],repository);
  }
  // A configured checkout is already the build source. Keep the card and
  // project switcher in sync even before a manual directory selection.
  const configured = sources.sourceRepository.origin === 'configured'
    ? sources.sourceRepository.repository : null;
  const checkout = binding || (configured !== directories[0].summary.repository && configured);
  let card;
  const testsLabel = tests === root ? '整个项目' : localSuite(root,tests) ?? '团队工作副本';
  let summary;
  if (directories.length > 1 && !(binding && !pending.length && !Object.keys(platforms).length)) {
    card = directoriesCard(title, tests, root, directories, pending, targets);
    const source = Object.keys(platformLabels).filter(id => platforms[id]).map(id => {
      const entry = directories.find(item => item.directory === platforms[id].directory);
      return `${platformLabels[id]} ${entry.name} · ${gitLine(entry.summary)}`;
    }).join(' · ') || '没找到 iOS 或 Android 工程';
    summary = {kind: `${directories.length} 个目录`, brief: `${directories.length} 个目录`, tests: testsLabel, source};
  } else {
    const split = !!checkout || (!configured && !Object.keys(platforms).length);
    const git = checkout ? gitSummary(checkout) : split ? null : directories[0].summary;
    const found = checkout ? detectPlatforms(checkout) : platforms;
    card = singleCard(title, tests, root, git, found, split, targets);
  }
  if (!summary) {
    const git = checkout ? gitSummary(checkout) : directories[0].summary;
    const kind = checkout ? '分仓' : '源码同仓';
    const where = git && checkout ? `源码 \`${tilde(git.repository)}\`` : kind;
    summary = {kind, brief: git?.branch ? `${kind} · ${git.branch}` : kind, tests: testsLabel,
      source: git && (checkout || configured || Object.keys(platforms).length) ? `${where} · ${gitLine(git)}` : '缺业务源码'};
  }
  const issues = Object.values(targets).filter(target => target.issue);
  if (issues.length && !pending.length) {
    card.status = {text:'测试分支待确认',tone:'pending'};
    card.note = issues[0].issue;
  }
  if (Object.keys(targets).length) {
    const active = Object.entries(targets).map(([id,target]) => platformLabels[id] + ' ' + targetLine(target)).join(' · ');
    summary.source = active + ' · 本地 ' + summary.source;
    summary.brief = active;
  }
  return {
    ...sources,
    tests,
    directories: directories.map(({directory, name: label, summary, found}) => ({directory, name: label, ...summary, found})),
    platforms,
    platformStatus,
    targets,
    pending,
    summary,
    card,
  };
}

export function selectedRepository(directory) {
  const repository = gitRoot(directory);
  if (!repository) throw Error('所选目录不属于本地 Git 工作区');
  return repository;
}

function sourceLocation(project, binding, configurations, tests) {
  if (binding) return {origin: 'selected', directory: binding};
  const configs = Object.values(configurations);
  if (configs.length === 1 && configs[0].repository) {
    return {origin: 'configured', directory: resolve(tests, configs[0].repository)};
  }
  return {origin: 'project', directory: project};
}

function discoveredApp(repository, configurations) {
  let name = basename(repository);
  while (Object.hasOwn(configurations, name)) name += '-source';
  return name;
}

export function inspectSources(project, binding, tests = project) {
  const configurations = apps(tests);
  const {origin, directory} = sourceLocation(project, binding, configurations, tests);
  const repository = gitRoot(directory);
  const sourceApps = Object.keys(configurations);
  if (!repository) return {sourceApps, sourceRepository: {origin, directory, state: 'chooseDirectory'}};
  if (!sourceApps.length || (binding && sourceApps.length > 1)) sourceApps.push(discoveredApp(repository, configurations));
  const head = optionalRef(repository, 'rev-parse', '--verify', 'HEAD');
  const branch = optionalRef(repository, 'symbolic-ref', '--quiet', '--short', 'HEAD');
  return {sourceApps, sourceRepository: {
    origin, repository, name: basename(repository), state: head ? 'ready' : 'unborn',
    branch, head, ...gitRefs(repository),
  }};
}

function gitRefs(repository) {
  const refs = prefix => git(repository, 'for-each-ref', '--count=257', '--format=%(refname)', prefix)
    .split('\n').filter(Boolean).map(ref => ref.slice(prefix.length));
  const branches = refs('refs/heads/');
  const tags = refs('refs/tags/');
  return {branches: branches.slice(0, 256), tags: tags.slice(0, 256),
    branchesTruncated: branches.length > 256, tagsTruncated: tags.length > 256,
  };
}

function commitOf(repository, revision) {
  return execFileSync('git', ['-C', repository, 'rev-parse', '--verify', '--end-of-options', revision + '^{commit}'],
    {encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe']}).trim();
}

// `located` maps a platform to the checkout project_inspect chose for it in a project with several directories.
export function resolveSource(project, requested, projects, binding, tests = project, located = {}, saved = {}) {
  const {app, revision} = requested ?? {};
  if (typeof app !== 'string' || revision !== undefined && (typeof revision !== 'string' || !/^[\p{L}\p{N}_./+-]{1,180}$/u.test(revision) || revision.startsWith('-'))) {
    throw Error('请提供 App 和 Git 分支、标签或提交');
  }
  const configurations = apps(tests);
  const count = Object.keys(configurations).length;
  const configured = Object.hasOwn(configurations, app);
  const config = configured ? configurations[app] : {};
  const selected = !configured || count === 1 ? binding : null;
  const directory = selected ||
    (config.repository && resolve(tests, config.repository)) || project;
  const wanted = ['ios', 'android'].filter(p => projects.includes(p));
  const spread = !config.repository && wanted.some(name => located[name]);
  if (spread) {
    if (!configured && app !== basename(project)) throw Error(`多目录项目的 app 要传项目名 ${basename(project)}（不是子目录名 ${app}），或先在 testlab.sources.json 里配置 ${app}`);
  } else {
    const repository = selectedRepository(directory);
    if (!configured && ((count && !(count > 1 && binding)) || app !== discoveredApp(repository, configurations))) {
      throw Error('源码仓库与请求的 App 不一致');
    }
  }
  const platforms = {};
  const commits = new Map();
  for (const name of wanted) {
    let build = config[name];
    if (build?.autoIOS) throw Error('请使用显式构建配置，或省略 iOS 配置以自动识别工程');
    // The exact workspace is discovered after checkout. Never replace an explicit build.
    if (!build && name==='ios' && (located.ios || detectPlatforms(directory).ios))
      build={autoIOS:true};
    if (!build?.autoIOS && (!Array.isArray(build?.command) || !build.command.length || build.command.some(s => typeof s !== 'string') ||
        typeof build.artifact !== 'string' || typeof build.appId !== 'string' || !build.appId)) throw Error('已识别 Git 仓库，但缺少 ' + name + ' 的构建命令、产物路径或 App ID');
    const repository = build.repository ? selectedRepository(resolve(tests, build.repository))
      : spread && located[name] ? selectedRepository(located[name]) : selectedRepository(directory);
    if (revision !== undefined && !commits.has(repository)) {
      let pinned;
      try { pinned = {revision, commit: commitOf(repository, revision)}; } catch { pinned = null; }
      commits.set(repository, pinned);
    }
    platforms[name] = build.autoIOS ? {autoIOS:true,directory:'.',repository} :
      {directory:build.directory ?? '.', command:build.command, artifact:build.artifact, appId:build.appId, repository};
  }
  if (!Object.keys(platforms).length) throw Error('源码运行需要 ios 或 android 项目');
  if (revision === undefined) {
    for (const [platform,spec] of Object.entries(platforms)) {
      const target = resolveTarget(saved[platform],spec.repository);
      if (target?.issue) throw Error(platformLabels[platform] + ' · ' + target.issue);
      spec.revision = target?.branch ?? optionalRef(spec.repository,'symbolic-ref','--quiet','--short','HEAD') ?? 'HEAD';
      spec.commit = target?.commit ?? commitOf(spec.repository,'HEAD');
    }
    const first = Object.values(platforms)[0];
    return {app, revision:first.revision, followTargets:true, commit:first.commit, repository:first.repository, platforms};
  }
  if (![...commits.values()].some(Boolean)) commitOf(platforms[wanted[0]].repository, revision);
  // A branch or tag applies only where it exists. The other checkouts build their current branch.
  for (const [repository, pinned] of commits) {
    if (pinned) continue;
    commits.set(repository, {revision: optionalRef(repository, 'symbolic-ref', '--quiet', '--short', 'HEAD') ?? 'HEAD', commit: commitOf(repository, 'HEAD')});
  }
  for (const spec of Object.values(platforms)) Object.assign(spec, commits.get(spec.repository));
  const first = Object.values(platforms).find(spec => spec.revision === revision) ?? Object.values(platforms)[0];
  return {app, revision, commit: first.commit, repository: first.repository, platforms};
}
