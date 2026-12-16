import {execFileSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync, realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, join, relative, resolve, sep} from 'node:path';

export const configNames = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map(ext => 'playwright.config.' + ext);
const ignoredEntries = new Set(['.git', '.testlab-init', '.DS_Store']);
export const platformLabels = {ios: 'iOS', android: 'Android'};

// A dedicated test project keeps the suite at its root. Beside app code the suite lives in testlab/.
export function testsDirectory(project) {
  if (configNames.some(name => existsSync(join(project, name)))) return project;
  const nested = join(project, 'testlab');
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

const skippedFolders = new Set(['node_modules', 'Pods', 'build', 'DerivedData', 'Carthage', 'vendor', 'testlab']);
const serviceMarkers = ['package.json', 'go.mod', 'pom.xml', 'pyproject.toml', 'requirements.txt', 'Cargo.toml'];

function folders(directory) {
  try {
    return readdirSync(directory, {withFileTypes: true}).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch {
    return [];
  }
}

function androidApplication(folder) {
  const file = ['build.gradle.kts', 'build.gradle'].map(name => join(folder, name)).find(existsSync);
  return !!file && /android[.-]application/.test(readFileSync(file, 'utf8'));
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
        const module = names.sort((a, b) => Number(b === 'app') - Number(a === 'app')).map(name => join(directory, name)).find(androidApplication);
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

function singleCard(name, tests, project, summary, platforms, split) {
  const waiting = split && !summary;
  const rows = [{label: '测试代码', text: tests === project ? '整个项目' : tests !== join(project,'testlab') ? '团队工作副本' : existsSync(tests) ? '`testlab/`' : '`testlab/` · 第一次写用例时新建'}];
  if (waiting) {
    rows.push({label: '业务源码', text: '这个项目只有测试代码，没找到 iOS 或 Android 工程'});
  } else {
    rows.push({label: '业务源码', text: split ? `\`${tilde(summary.repository)}\`` : '同一个仓库'});
    rows.push({label: 'Git', text: summary.repository ? `${gitLine(summary)} · ${summary.tags.length}${summary.tagsTruncated ? '+' : ''} 个标签` : gitLine(summary)});
    rows.push({label: '构建', text: buildLine(platforms) || '没找到 iOS 或 Android 工程'});
  }
  return {
    title: `项目 · ${name}`,
    status: waiting ? {text: '缺业务源码', tone: 'pending'} : {text: '已记住', tone: 'done'},
    rows,
    note: waiting ? '只问这一次，按项目记住' : `${name} 的新对话直接沿用`,
    ...(split && {action: {kind: 'pickDirectory', label: waiting ? '选择源码目录…' : '换目录…', primary: waiting, tool: 'source_bind', arguments: {}}}),
  };
}

function directoriesCard(name, tests, project, directories, pending) {
  const waiting = pending[0];
  const dirs = directories.map(entry => {
    const used = Object.keys(platformLabels).filter(id => entry.used.includes(id));
    const offered = waiting && entry.found[waiting.platform];
    if (offered) used.push(waiting.platform);
    const roles = used.map(id => `${platformLabels[id]} · \`${entry.found[id].build}\``);
    if (entry.directory === project) roles.unshift(tests === project ? '主目录 · 测试代码' : tests === join(project,'testlab') ? '主目录 · 测试代码 `testlab/`' : '主目录');
    const unused = !roles.length && (entry.found.ios || entry.found.android) && !offered;
    const role = roles.join(' · ') || (entry.found.service && !unused ? '接口服务' : '不参与构建');
    return {
      name: entry.name,
      role,
      detail: gitLine(entry.summary),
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
    note: waiting ? '选一次，按项目记住' : `按 ${name} 的目录记住，目录有增减时重新识别`,
    ...(none && {action: {kind: 'pickDirectory', label: '选择源码目录…', primary: true, tool: 'source_bind', arguments: {}}}),
  };
}

// What Test Lab found in the conversation's project and which checkout builds each platform.
export function inspectProject({root, name, dirs}, binding, picks, tests = testsDirectory(root)) {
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
  // A configured checkout is already the build source. Keep the card and
  // project switcher in sync even before a manual directory selection.
  const configured = sources.sourceRepository.origin === 'configured'
    ? sources.sourceRepository.repository : null;
  const checkout = binding || (configured !== directories[0].summary.repository && configured);
  let card;
  const testsLabel = tests === root ? '整个项目' : tests === join(root,'testlab') ? '`testlab/`' : '团队工作副本';
  let summary;
  if (directories.length > 1 && !(binding && !pending.length && !Object.keys(platforms).length)) {
    card = directoriesCard(title, tests, root, directories, pending);
    const source = Object.keys(platformLabels).filter(id => platforms[id]).map(id => {
      const entry = directories.find(item => item.directory === platforms[id].directory);
      return `${platformLabels[id]} ${entry.name} · ${gitLine(entry.summary)}`;
    }).join(' · ') || '没找到 iOS 或 Android 工程';
    summary = {kind: `${directories.length} 个目录`, brief: `${directories.length} 个目录`, tests: testsLabel, source};
  } else {
    const split = !!checkout || (!configured && !Object.keys(platforms).length);
    const git = checkout ? gitSummary(checkout) : split ? null : directories[0].summary;
    const found = checkout ? detectPlatforms(checkout) : platforms;
    card = singleCard(title, tests, root, git, found, split);
  }
  if (!summary) {
    const git = checkout ? gitSummary(checkout) : directories[0].summary;
    const kind = checkout ? '分仓' : '源码同仓';
    const where = git && checkout ? `源码 \`${tilde(git.repository)}\`` : kind;
    summary = {kind, brief: git?.branch ? `${kind} · ${git.branch}` : kind, tests: testsLabel,
      source: git && (checkout || configured || Object.keys(platforms).length) ? `${where} · ${gitLine(git)}` : '缺业务源码'};
  }
  return {
    ...sources,
    tests,
    directories: directories.map(({directory, name: label, summary, found}) => ({directory, name: label, ...summary, found})),
    platforms,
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
export function resolveSource(project, requested, projects, binding, tests = project, located = {}) {
  const {app, revision} = requested ?? {};
  if (typeof app !== 'string' || typeof revision !== 'string' || !/^[\p{L}\p{N}_./+-]{1,180}$/u.test(revision) || revision.startsWith('-')) {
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
    if (!configured && app !== basename(project)) throw Error('多目录项目请用项目名作为 App，或在 testlab.sources.json 里配置');
  } else {
    const repository = selectedRepository(directory);
    if (!configured && ((count && !(count > 1 && binding)) || app !== discoveredApp(repository, configurations))) {
      throw Error('源码仓库与请求的 App 不一致');
    }
  }
  const platforms = {};
  const commits = new Map();
  for (const name of wanted) {
    const build = config[name];
    if (!build || !Array.isArray(build.command) || !build.command.length || build.command.some(s => typeof s !== 'string') ||
        typeof build.artifact !== 'string' || typeof build.appId !== 'string' || !build.appId) throw Error('已识别 Git 仓库，但缺少 ' + name + ' 的构建命令、产物路径或 App ID');
    const repository = build.repository ? selectedRepository(resolve(tests, build.repository))
      : spread && located[name] ? selectedRepository(located[name]) : selectedRepository(directory);
    if (!commits.has(repository)) {
      let pinned;
      try { pinned = {revision, commit: commitOf(repository, revision)}; } catch { pinned = null; }
      commits.set(repository, pinned);
    }
    platforms[name] = {directory:build.directory ?? '.', command:build.command, artifact:build.artifact, appId:build.appId, repository};
  }
  if (!Object.keys(platforms).length) throw Error('源码运行需要 ios 或 android 项目');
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
