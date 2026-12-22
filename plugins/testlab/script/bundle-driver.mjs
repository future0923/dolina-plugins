// Both staging and the publisher build this file from the reviewed local tree.
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from '../team/node_modules/esbuild/lib/main.js';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const schema = readFileSync(new URL('../team/schema.sql', import.meta.url), 'utf8');
const {outputFiles} = await build({
  absWorkingDir:workspace, entryPoints:['packages/plugin/dist/'+(process.argv[2]==='index'?'code-index':'mysql-driver')+'.mjs'],
  write:false, bundle:true, platform:'node', format:'esm', target:'node24',
  minify:true, legalComments:'inline',
  banner:{js:"import {createRequire as makeRequire} from 'node:module';const require=makeRequire(import.meta.url);"},
  define:{TESTLAB_SCHEMA:JSON.stringify(schema)},
});
process.stdout.write(outputFiles[0].contents);
