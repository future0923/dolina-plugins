// Binds a project to a team session without a database, for offline tests of the team working copy.
import {writePrivate} from '../packages/plugin/dist/team.mjs';

export function bindTeam(paths,{project='qa',actor='runner',instance='test-instance'}={}) {
  writePrivate(paths.dir,'mysql.local.json',{connection:'0'.repeat(64),project,local:'test',
    session:{instance,actor,token:'offline-test-token'}});
}
