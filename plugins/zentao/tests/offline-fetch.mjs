// Loaded into the old Worker via --import. No request can reach a real site.
// The trace contains only fixture paths and responses, never login data.
const trace = JSON.parse(process.env.REPLAY_RESPONSES);
delete process.env.REPLAY_RESPONSES;
const check = (ok) => {
  if (!ok) process.exit(76);
};
process.on('exit', () => {
  if (trace.length) process.exitCode = 77;
});
let session;
globalThis.fetch = async (url, options) => {
  check(url.origin === 'https://fixture.invalid' && !url.search && !url.hash);
  const method = options.method ?? 'GET';
  const step = trace.shift();
  check(step && method === step.method && url.pathname === '/lab/site/' + step.path);
  check(options.headers?.Cookie === session);
  const headers = {};
  if (step.path === 'api-getsessionid.json') {
    session = 'sid=' + step.body.sessionID;
  } else if (step.path === 'user-login.html') {
    session = 'sid=rotated-id-123';
    headers['set-cookie'] = session + '; Path=/lab/site/; HttpOnly';
  } else if (method === 'POST') {
    for (const [key, values] of Object.entries(step.fields ?? {})) {
      check(JSON.stringify(options.body.getAll(key)) === JSON.stringify(values));
    }
    check(options.body.get('comment') === '确认&lt;修复&gt;');
  }
  if (step.drop) throw new TypeError('test interrupted response');
  if (step.image) headers['content-type'] = 'image/png';
  const body = step.image ? Buffer.from(step.image, 'base64') : typeof step.body === 'string'
    ? step.body : JSON.stringify(step.body);
  return new Response(body, {status:step.status ?? 200, headers});
};
