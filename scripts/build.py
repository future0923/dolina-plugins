"""Build client, ABI-bound native plugins and writer. No signing key in CI."""
from pathlib import Path
import platform, os, sys, json, subprocess, shutil, hashlib

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT)
out = ROOT / 'dist'
out.mkdir(exist_ok=True)
target = ROOT / 'target'
release = target / 'release'
os.environ['CARGO_TARGET_DIR'] = str(target)
client = ROOT / 'build/client'
os_name = sys.platform
mac, win = os_name == 'darwin', os_name == 'win32'
exe = '.exe' if win else ''
sdk = 'libdolina_desktop_sdk.dylib' if mac else 'dolina_desktop_sdk.dll' if win else 'libdolina_desktop_sdk.so'
log = ROOT / 'host.jsonl'
def run(*args, **opts):
    subprocess.run(args, check=True, **opts)
def compile_host(bin_name, locked):
    options = ['cargo','rustc','--manifest-path',client/'Cargo.toml','--bin',bin_name,
               '--release','--message-format=json-render-diagnostics']
    if locked:
        options.append('--locked')
    options += ['--','-Cprefer-dynamic']
    if not win:
        options += ['-Clink-arg=-Wl,-rpath,'+('@executable_path' if mac else '$ORIGIN')]
    with log.open('wb') as f:
        run(*options,stdout=f)
def sha(f):
    return hashlib.sha256(f.read_bytes()).hexdigest()

if mac and platform.machine() == 'x86_64':
    import intel_mac
    client = intel_mac.prepare(client, target, out)
    intel_mac.verify(out)
shutil.copyfile('host/Cargo.lock',client/'Cargo.lock')
os.environ.pop('DOLINA_DESKTOP_ABI', None)
os.environ['DOLINA_DESKTOP_PUBLISHER'] = '4616761ed7958bacae30d1a350b85d368b5395cac487043fd6e79c519bb20fbc'
compile_host('dolina-desktop',False)
abi = sha(release/sdk)
os.environ['DOLINA_DESKTOP_ABI'] = abi
compile_host('dolina-desktop',True)
if sha(release/sdk) != abi:
    sys.exit('Runtime changed')
stdlib = Path(subprocess.check_output(['rustc','--print','target-libdir'],text=True).strip())
for lib in stdlib.glob('std-*.dll' if win else 'libstd-*.dylib' if mac else 'libstd-*.so'):
    shutil.copy2(lib,out)
if win and not list(out.glob('std-*.dll')):
    sysroot = Path(subprocess.check_output(['rustc','--print','sysroot'],text=True).strip())
    for lib in (sysroot/'bin').glob('std-*.dll'):
        shutil.copy2(lib,out)
shutil.copy2(release/sdk,out)
shutil.copy2(release/('dolina-desktop'+exe),out/('dolina'+exe))
if win:
    os.environ['PATH'] = str(out)+os.pathsep+os.environ['PATH']
elif not mac:
    os.environ['LD_LIBRARY_PATH'] = str(out)
modules=[]
for name in ('zentao','testlab'):
    module=out/(name+'.module')
    run('node','host/sdk/desktop/module.mjs','--source','plugins/'+name,'--out',module,
        '--artifacts',log,'--cache',ROOT/'module-cache')
    if mac:
        run('codesign','--force','--sign','-',module)
    modules.append(module)
compile_host('probe',True)
shutil.copy2(release/('probe'+exe),out)
run(out/('probe'+exe), *modules)
run('cargo','build','--release','--manifest-path','plugins/testlab/Cargo.toml','--bin','testlab-writer')
run('cargo','build','--release','--manifest-path','plugins/testlab/Cargo.toml','-p','testlab-capture')
run('node','plugins/testlab/script/stage-native.mjs',out/'testlab')
# The native task source ships only data plus the separately signed module.
zen = ROOT/'plugins/zentao/plugin'
doc = json.loads((zen/'dolina-plugin.json').read_bytes())
if (doc['execution'] != 'native' or 'main' in doc or 'runtime' in doc or doc['files']
        or set(zen.iterdir()) != {zen/'dolina-plugin.json'}):
    sys.exit('Unexpected executable or runtime in native ZenTao declaration')
shutil.copytree(zen,out/'zentao')
for name in ('zentao','testlab'):
    run(out/('dolina'+exe),'--plugin-worker-dev','validate',out/name)
(out/'receipt.json').write_text(json.dumps(dict(sdk=abi,platform=os_name,
    files={f.relative_to(out).as_posix():sha(f) for f in out.rglob('*') if f.is_file()})))
