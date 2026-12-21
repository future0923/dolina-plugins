import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {duplexPair} from 'node:stream';
import test from 'node:test';
import {serveClient} from '../packages/plugin/dist/protocol.mjs';
import {testsDirectory} from '../packages/plugin/dist/source-config.mjs';

test('HTTP approval and execution use the same suite even with two environment files', async t => {
  const project = mkdtempSync(join(tmpdir(), 'suite-env-'));
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'suite-profile-')));
  const previousProfile = process.env.DOLINA_DATA_DIR;
  t.after(() => {
    if (previousProfile === undefined) delete process.env.DOLINA_DATA_DIR;
    else process.env.DOLINA_DATA_DIR = previousProfile;
  });
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.end('ok');
  });
  const [client, socket] = duplexPair();
  t.after(() => {
    client.destroy();
    socket.destroy();
    server.close();
    rmSync(project, {recursive:true, force:true});
    rmSync(profile, {recursive:true, force:true});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const nested = join(project, 'testlab');
  mkdirSync(nested);
  function configure(dir, path) {
    const bytes = JSON.stringify({local:{baseURL:base + path}});
    writeFileSync(join(dir, 'testlab.environments.json'), bytes);
    return createHash('sha256').update(bytes).digest('hex');
  }
  const rootDigest = configure(project, '/root');
  const nestedDigest = configure(nested, '/nested');
  let team;
  serveClient(socket, {
    project,
    get tests() { return team?.directory ?? team ?? testsDirectory(project); },
    get team() { return team && typeof team === 'object' ? team : null; },
  });
  let id = 0;
  async function rpc(method, params = {}) {
    const response = once(client, 'data');
    client.write(JSON.stringify({jsonrpc:'2.0', id:++id, method, params}) + '\n');
    return JSON.parse((await response)[0]).result;
  }
  await rpc('initialize');
  async function selection() {
    const {tools} = await rpc('tools/list');
    return tools.find(tool => tool.name === 'http_request')._meta['dolina/environmentRoot'];
  }
  const request = digest => rpc('tools/call', {
    name:'http_request', arguments:{environment:'local', path:'/items'},
    _meta:{'dolina/environmentDigest':digest}
  });
  assert.equal(await selection(), 'subdirectory');
  assert.equal((await request(rootDigest)).isError, true);
  assert.equal(JSON.parse((await request(nestedDigest)).content[0].text).status, 200);
  configure(nested, '/changed');
  assert.equal((await request(nestedDigest)).isError, true);
  writeFileSync(join(project, 'playwright.config.ts'), '');
  assert.equal(await selection(), 'project');
  assert.equal(JSON.parse((await request(rootDigest)).content[0].text).status, 200);
  assert.deepEqual(requests, ['/nested/items', '/root/items']);
  team = join(project, 'unreviewed');
  assert.equal(await selection(), 'unavailable');
  const work = join(profile, 'testlab', 'abc123', 'teams', 'member', 'draft');
  mkdirSync(work, {recursive:true});
  process.env.DOLINA_DATA_DIR = profile;
  team = {directory:work};
  const tools = (await rpc('tools/list')).tools;
  assert.deepEqual(tools.find(tool => tool.name === 'http_request')._meta, {
    'dolina/environmentRoot':'plugin-data',
    'dolina/environmentDirectory':'testlab/abc123/teams/member/draft',
  });
});
