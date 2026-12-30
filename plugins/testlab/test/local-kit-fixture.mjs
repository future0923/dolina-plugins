import {mkdirSync,realpathSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

// Mirror npm's file:./kit resolution. A link to the entire workspace's
// node_modules would load the source checkout even in a signed-package test.
export function linkLocalKit(suite){
  const dependencies=realpathSync(fileURLToPath(new URL('../node_modules',import.meta.url)));
  const modules=join(suite,'node_modules');
  mkdirSync(join(modules,'@dolina'),{recursive:true});
  for(const name of ['@playwright','playwright','playwright-core'])
    symlinkSync(join(dependencies,name),join(modules,name),'junction');
  symlinkSync(join(suite,'kit'),join(modules,'@dolina/testlab'),'junction');
}
