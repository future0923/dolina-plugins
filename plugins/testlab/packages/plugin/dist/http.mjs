import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export async function httpRequest(project, {environment, path, method = 'GET'}, binding) {
  if (!['GET', 'HEAD'].includes(method)) throw Error('此工具只接受 GET 或 HEAD');
  const file = await open(join(project, 'testlab.environments.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let config;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 65536) throw Error('环境清单必须是 64 KiB 以内的普通文件');
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw Error('环境清单已发生变化');
    config = bytes.subarray(0, offset);
  } finally { await file.close(); }
  if (binding && createHash('sha256').update(config).digest('hex') !== binding) throw Error('审批后环境配置已变化');
  const entries = JSON.parse(config);
  if (!Object.hasOwn(entries, environment)) throw Error('环境未配置');
  const base = new URL(entries[environment].baseURL);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw Error('无效的环境地址');
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\\x00-\x1f#]/.test(path)) throw Error('请提供环境内的接口路径');
  const url = new URL(base.pathname.replace(/\/$/, '') + path, base.origin);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/')) throw Error('接口超出环境范围');
  const response = await fetch(url, {method, redirect:'manual', signal:AbortSignal.timeout(10000)});
  const chunks=[]; let size=0,truncated=false;
  for await (const chunk of response.body ?? []) {
    const left=65536-size; chunks.push(chunk.subarray(0,left));size+=Math.min(chunk.length,left);
    if (chunk.length>left){truncated=true;break;}
  }
  return {environment,method,path,status:response.status,contentType:response.headers.get('content-type'),body:Buffer.concat(chunks).toString('utf8'),truncated};
}
