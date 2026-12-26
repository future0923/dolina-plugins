import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

// Dolina installs into immutable release directories. A development update
// can keep the same manifest version, so compare the actual installation.
export const installation = createHash('sha256').update(realpathSync(new URL('../',import.meta.url))).digest('hex');

// Windows emulates POSIX mode bits. Require a user-owned path with no
// allow entries for other principals besides SYSTEM and Administrators.
export function privatePath(file,info) {
  if(process.platform!=='win32')return info.uid===process.getuid()&&!(info.mode&0o077);
  const script=`
    $ErrorActionPreference='Stop'
    $sid=[Security.Principal.SecurityIdentifier]
    $me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $acl=Get-Acl -LiteralPath $env:TESTLAB_ACL_PATH
    if ($acl.GetOwner($sid).Value -ne $me) {exit 1}
    foreach ($entry in $acl.GetAccessRules($true,$true,$sid)) {
      if ($entry.AccessControlType -eq 'Allow' -and $entry.IdentityReference.Value -notin @($me,'S-1-5-18','S-1-5-32-544')) {exit 1}
    }
    'ok'`;
  try {
    const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    return execFileSync(shell,['-NoProfile','-NonInteractive','-Command',script],
      {env:{...process.env,TESTLAB_ACL_PATH:file},encoding:'utf8',windowsHide:true,timeout:5000,stdio:['ignore','pipe','ignore']}).trim()==='ok';
  } catch {return false;}
}

// Do not share project databases, team grants or a live socket across host
// profiles. Explicit Test Lab roots remain authoritative for existing installs.
function storageRoot() {
  if (process.env.TESTLAB_DATA_DIR) return process.env.TESTLAB_DATA_DIR;
  if (process.env.DOLINA_DATA_DIR) return join(process.env.DOLINA_DATA_DIR, 'testlab');
  // Match agent_core::data_dir for a standalone relay. Preserve an existing
  // legacy store rather than opening an empty database beside it.
  const home = homedir();
  const legacy = join(home, 'Library', 'Application Support', 'Dolina', 'testlab');
  if (process.platform === 'darwin') return legacy;
  const preferred = process.platform === 'win32'
    ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
    : process.env.XDG_DATA_HOME && isAbsolute(process.env.XDG_DATA_HOME)
      ? process.env.XDG_DATA_HOME : join(home, '.local', 'share');
  const current = join(preferred, 'Dolina', 'testlab');
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

export function location(project = process.cwd(), data = storageRoot()) {
  const canonical = realpathSync(project);
  const hash = value => createHash('sha256').update(value).digest('hex');
  const root = resolve(data);
  const dir = join(root, hash(canonical));
  return { project: canonical, dir, shared: join(root, 'team-services'), key: hash(dir) };
}
export function endpoint(project, data) {
  const paths = location(project, data);
  // Windows pipes live in their own namespace. Profile and canonical project
  // both contribute to the key, so two profiles never share a server.
  if(process.platform==='win32')return {...paths,socketPath:'\\\\.\\pipe\\dolina-testlab-'+paths.key};
  // Darwin limits Unix socket paths to 104 bytes, even under long application data roots.
  const directory = '/tmp/dolina-testlab-' + process.getuid();
  mkdirSync(directory, {recursive: true, mode: 0o700});
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('Test Lab 通信目录权限无效');
  return {...paths, socketPath: join(directory, paths.key.slice(0, 32) + '.sock')};
}
