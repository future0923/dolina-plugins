import { serve } from "./sdk.mjs";
import { pathToFileURL } from "node:url";
import { createHash, createHmac, randomBytes } from "node:crypto";

const plural = { bug: "bugs", task: "tasks", story: "stories" };
const statusName = { active: "激活", resolved: "已解决", closed: "已关闭", wait: "待处理", doing: "进行中", done: "已完成", cancel: "已取消", draft: "草稿", reviewing: "评审中" };
const severityName = { 1: "致命", 2: "严重", 3: "一般", 4: "轻微" };
const bugTypeName = { codeerror: "代码错误", config: "配置相关", install: "安装部署", security: "安全相关", performance: "性能问题", designdefect: "设计缺陷" };
const resolutionName = { fixed: "已解决", notrepro: "无法重现", duplicate: "重复", bydesign: "设计如此", postponed: "延期", willnotfix: "不予解决" };
const identity = value => typeof value === "object" && value ? String(value.account ?? "") : String(value ?? "");
const person = value => typeof value === "object" && value ? String(value.realname || value.account || "") : String(value ?? "");
const safeText = (value, max = 256) => {
  let text = String(value ?? "").slice(0, max);
  while (Buffer.byteLength(text) > max) text = text.slice(0, -1);
  return text;
};
const plain = value => String(value ?? "").replace(/<(br\b[^>]*|\/p|\/div|\/li|\/tr)>/gi, "\n").replace(/<[^>]*>/g, "")
  .replace(/&(?:nbsp|lt|gt|quot|amp|#39);/g, match => ({ "&nbsp;":" ", "&lt;":"<", "&gt;":">", "&quot;":'"', "&amp;":"&", "&#39;":"'" })[match]).trim();
const number = value => {
  const id = String(value);
  if (!/^[1-9][0-9]{0,9}$/.test(id)) throw new Error("invalid_id");
  return id;
};

function checkSession(response) {
  const location = response.headers.get("location") ?? "";
  if (response.status === 401 || (response.status >= 300 && response.status < 400 && /user-login[.\-?]/i.test(location))) {
    response.body?.cancel().catch(() => {});
    throw new Error("zentao_session_expired");
  }
}

async function json(base, path, signal, { cookie, form, onCookies } = {}) {
  const url = new URL(path, base);
  const response = await fetch(url, {
    method: form ? "POST" : "GET",
    headers: { Accept: "application/json", ...(cookie ? { Cookie: cookie } : {}),
      ...(form ? { "X-Requested-With": "XMLHttpRequest", Referer: new URL("user-login.html", base).href } : {}) },
    body: form,
    redirect: "manual",
    signal,
  });
  if (cookie && !onCookies) checkSession(response);
  if (onCookies && response.status === 401) throw new Error("zentao_login_failed");
  onCookies?.(response.headers.getSetCookie());
  if (!response.ok || !response.body) throw Object.assign(new Error("zentao_request_failed"), { status: response.status });
  const buffers = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 4 * 1024 * 1024) throw new Error("zentao_response_too_large");
    buffers.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(buffers)); }
  catch {
    if (cookie && !onCookies && /<form\b[^>]*user-login/i.test(Buffer.concat(buffers).toString("utf8", 0, 8192))) throw new Error("zentao_session_expired");
    throw new Error("zentao_response_invalid");
  }
  if (cookie && !onCookies && /user-login[.\-?]/i.test(value?.locate ?? "")) throw new Error("zentao_session_expired");
  if (!value || typeof value !== "object" || value.error || value.status === "fail") throw new Error("zentao_response_invalid");
  return value;
}

function legacyData(value) {
  const data = typeof value.data === "string" ? JSON.parse(value.data) : value.data ?? value;
  if (/user-login[.\-?]/i.test(data?.locate ?? "")) throw new Error("zentao_session_expired");
  if (!data || typeof data !== "object" || data.locate || value.status === "failed") throw new Error("zentao_read_failed");
  return data;
}

// One bounded, process-local session. Never persist cookies or plaintext credentials.
const salt = randomBytes(32);
let current;
function invalidate(entry) {
  if (!entry || entry !== current) return;
  clearTimeout(entry.timer);
  current = undefined;
}
export async function client(connection) {
  if (connection.token) throw new Error("zentao_password_required");
  const key = createHmac("sha256", salt).update(JSON.stringify([connection.url, connection.account, connection.secret])).digest("hex");
  if (current?.key === key && performance.now() < current.expires) return current.pending;
  invalidate(current);
  const entry = { key, expires: performance.now() + 300_000 };
  entry.timer = setTimeout(() => invalidate(entry), 300_000).unref();
  current = entry;
  entry.pending = login(connection).catch(error => { invalidate(entry); throw error; });
  return entry.pending;
}

async function login(connection) {
  if (connection.token) throw new Error("zentao_password_required");
  const base = new URL(connection.url.replace(/\/user-login(?:-[^/]+)?\.(?:html|json)\/?$|\/+$/g, "") + "/");
  const candidates = base.pathname === "/" ? [base, new URL("zentao/", base)] : [base];
  let reachable = false;
  for (const candidate of candidates) {
    const session = await json(candidate, "api-getsessionid.json", AbortSignal.timeout(2500)).then(legacyData).catch(error => {
      reachable ||= error.message === "zentao_response_invalid" || error.status >= 400 && error.status < 500;
      return null;
    });
    reachable ||= !!session;
    if (!session || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(session.sessionName)
        || !/^[A-Za-z0-9,-]{10,128}$/.test(session.sessionID)) continue;
    let cookie = `${session.sessionName}=${session.sessionID}`;
    const signal = AbortSignal.timeout(4000);
    const challenge = await fetch(new URL("user-refreshRandom.html", candidate), { headers: { Cookie: cookie }, redirect: "error", signal });
    if (!challenge.ok || !challenge.body) throw new Error("zentao_challenge_failed");
    const chunks = [];
    let length = 0;
    for await (const chunk of challenge.body) {
      length += chunk.byteLength;
      if (length > 24) throw new Error("zentao_challenge_failed");
      chunks.push(chunk);
    }
    const rand = Buffer.concat(chunks).toString("utf8").trim();
    if (!/^\d{1,20}$/.test(rand)) throw new Error("zentao_challenge_failed");
    const md5 = value => createHash("md5").update(value).digest("hex");
    const login = await json(candidate, "user-login.html", signal, {
      cookie,
      onCookies(headers) {
        // Some installations rotate their session ID after successful login.
        for (const header of headers) {
          const [name, value] = header.split(";", 1)[0].split("=");
          if (name !== session.sessionName) continue;
          if (!/^[A-Za-z0-9,-]{10,128}$/.test(value ?? "")) throw new Error("zentao_login_failed");
          cookie = name + "=" + value;
        }
      },
      form: new URLSearchParams({ account: connection.account, password: md5(md5(connection.secret) + rand),
        verifyRand: rand, referer: candidate.pathname, keepLogin: "0", captcha: "" }),
    });
    if (login.result !== "success") throw new Error("zentao_login_failed");
    return { base: candidate, cookie, request: async path => legacyData(await json(candidate, path, AbortSignal.timeout(4000), { cookie })),
      submit: (path, form) => json(candidate, path, AbortSignal.timeout(8000), { cookie, form }) };
  }
  throw new Error(reachable ? "zentao_response_invalid" : "zentao_connection_unavailable");
}

async function legacyList(connection) {
  const { request: api } = await client(connection);
  const groups = await Promise.all(Object.keys(plural).map(async kind => {
    const results = new Map();
    const seen = new Set();
    for (let page = 1; page <= 4; page++) {
      const data = await api(`my-work-${kind}-assignedTo-0-id_desc-0-50-${page}.json`);
      const rows = data[plural[kind]];
      if (!rows || typeof rows !== "object") throw new Error("zentao_list_invalid");
      const entries = Object.values(rows);
      let added = false;
      for (const record of entries) {
        const id = String(record?.id ?? "");
        if (!/^[1-9][0-9]{0,9}$/.test(id) || seen.has(id)) continue;
        seen.add(id);
        added = true;
        if (identity(record.assignedTo) !== connection.account || ["closed", "done", "cancel"].includes(record.status)
            || (kind !== "bug" && record.status === "resolved")
            || kind === "story" && record.type && record.type !== "story") continue;
        const item = normalize(kind, record);
        results.set(item.id, item);
      }
      if (entries.length < 50 || !added) break;
    }
    return [...results.values()].slice(0, 100);
  }));
  return groups.flat().sort((left, right) => right.updated.localeCompare(left.updated));
}

async function detail(session, kind, id) {
  if (!Object.hasOwn(plural, kind)) throw new Error("invalid_task_kind");
  const payload = await session.request(`${kind}-view-${number(id)}.json`);
  const record = payload[kind];
  if (record === null) throw new Error("wrong_task");
  if (!record || typeof record !== "object") throw new Error("zentao_detail_unavailable");
  if (kind === "story" && record?.type && record.type !== "story") throw new Error("wrong_task");
  const task = normalizedDetail({ ...payload, history: payload.actions, verify: payload.verify || record?.verify }, kind, id);
  task.path = new URL(task.path, session.base).pathname;
  return task;
}

async function readImage(session, id) {
  const url = new URL(`file-read-${number(id)}.html`, session.base);
  const response = await fetch(url, { headers: { Cookie: session.cookie, Accept: "image/png, image/jpeg, image/webp" }, redirect: "manual", signal: AbortSignal.timeout(3000) });
  checkSession(response);
  const mime = response.headers.get("content-type")?.split(";")[0].trim();
  if (!response.ok || !response.body || !["image/png", "image/jpeg", "image/webp", "application/octet-stream"].includes(mime)) {
    throw new Error("attachment_unavailable");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 2 * 1024 * 1024) throw new Error("attachment_too_large");
    chunks.push(chunk);
  }
  return { data: Buffer.concat(chunks).toString("base64") };
}

function screenshots(record) {
  const files = Array.isArray(record.files) ? record.files : Object.values(record.files ?? {});
  const seen = new Set();
  return files.flatMap(file => {
    const id = String(file?.id ?? "");
    const name = file?.title || file?.name || "截图";
    const ext = String(file?.extension || String(name).split(".").pop()).toLowerCase();
    if (!/^[1-9][0-9]{0,9}$/.test(id) || !["png", "jpg", "jpeg", "webp"].includes(ext)
        || Number(file.size ?? 0) > 2 * 1024 * 1024 || seen.has(id)) return [];
    seen.add(id);
    return [{ id, name: safeText(plain(name).replace(/[\x00-\x1f\x7f]/g, " ").trim() || "截图", 160) }];
  }).slice(0, 4);
}

function normalize(kind, record, expanded = false) {
  const id = number(record.id);
  const base = {
    id, kind, title: safeText(plain(record.title || record.name) || id, 512),
    status: safeText(statusName[record.status] ?? record.status ?? "未知", 96),
    updated: safeText([record.lastEditedDate, record.assignedDate, record.openedDate].map(cleanDate).find(Boolean), 96),
    severity: kind === "bug" ? safeText(severityName[record.severity] ?? record.severity, 96) : "",
    path: `${kind}-view-${id}.html`,
  };
  if (!expanded) return base;
  const sections = [];
  if (kind === "bug") {
    const details = plain(record.steps);
    const matches = [...details.matchAll(/(?:^|\n)\s*[\[【](步骤|结果|期望)[\]】]\s*/g)];
    if (matches.length > 0 && matches[0].index === 0) {
      for (const [index, match] of matches.entries()) {
        const text = details.slice(match.index + match[0].length, matches[index + 1]?.index).trim();
        if (text) sections.push([match[1] === "步骤" ? "重现步骤" : match[1], safeText(text, 8192)]);
      }
    } else if (details) {
      sections.push(["重现步骤", safeText(details, 8192)]);
    }
  } else if (record.desc || record.spec) {
    sections.push(["描述", safeText(plain(record.desc || record.spec), 8192)]);
  }
  const specific = {
    bug: [["产品", record.productName || record.product], ["严重程度", base.severity], ["Bug 类型", record.typeName || bugTypeName[record.type] || record.type],
      ["影响版本", Array.isArray(record.openedBuild) ? record.openedBuild.map(person).join("、") : person(record.openedBuild)]],
    task: [["所属执行", record.executionName || record.execution], ["任务类型", record.typeName || record.type],
      ["工时", [["预计", record.estimate], ["消耗", record.consumed], ["剩余", record.left]].filter(([, hours]) => hours != null).map(([label, hours]) => `${label} ${hours}h`).join(" · ")],
      ["截止", cleanDate(record.deadline)]],
    story: [["产品", record.productName || record.product], ["来源", record.sourceName || record.source],
      ["阶段", record.stageName || record.stage], ["预计", record.estimate]],
  }[kind];
  const fields = [
    ...specific, ["模块", record.moduleName || person(record.module)], ["优先级", record.pri],
    ["创建", [person(record.openedBy), record.openedDate].filter(Boolean).join(" · ")],
    ["指派给", record.assignedTo === "closed" ? "" : person(record.assignedTo)],
  ].filter(([, value]) => value).map(([label, value]) => [label, safeText(value)]);
  const closed = [person(record.closedBy), cleanDate(record.closedDate), record.resolutionName || resolutionName[record.resolution] || record.resolution].filter(Boolean).join(" · ");
  if (record.status === "closed" && closed) fields.unshift(["关闭信息", safeText(closed)]);
  return { ...base, fields, sections, screenshots: screenshots(record) };
}

const cleanDate = value => typeof value === "string" && !value.startsWith("0000-") ? value : "";

function normalizedDetail(payload, kind, id) {
  if (!Object.hasOwn(plural, kind)) throw new Error("invalid_task_kind");
  const record = payload[kind];
  if (String(record?.id) !== id) throw new Error("wrong_task");
  const task = normalize(kind, {
    ...record, files: payload.files || record.files,
    productName: record.productName || payload.product?.name,
    executionName: record.executionName || payload.execution?.name,
    moduleName: record.moduleName || payload.bugModule?.name || payload.taskModule?.name || payload.storyModule?.name,
    openedBy: payload.users?.[identity(record.openedBy)] || record.openedBy,
    assignedTo: payload.users?.[identity(record.assignedTo)] || record.assignedTo,
    closedBy: payload.users?.[identity(record.closedBy)] || record.closedBy,
    steps: payload.steps || payload.description || record.steps,
    desc: payload.description || record.desc,
    spec: payload.spec || record.spec,
  }, true);
  if (!task.sections.length) {
    const description = plain(payload.spec || payload.description || record.spec || record.desc);
    if (description) task.sections.push(["描述", safeText(description, 8192)]);
  }
  const verify = kind === "story" ? plain(payload.verify || record.verify) : "";
  if (verify) task.sections.push(["验收标准", safeText(verify, 8192)]);
  task.history = Object.values(payload.history ?? record.actions ?? {}).filter(entry => entry && typeof entry === "object")
    .sort((left, right) => String(right.date).localeCompare(String(left.date)))
    .slice(0, 10).map(entry => safeText([entry.date, payload.users?.[identity(entry.actor)] || person(entry.actor),
      entry.action, plain(entry.comment)].filter(Boolean).join(" · "), 1024));
  return task;
}

async function writeBug(connection, task) {
  const id = number(task.id);
  const session = await client(connection);
  const payload = await session.request(`bug-view-${id}.json`);
  const record = payload.bug;
  if (String(record?.id) !== id) return { rejected:"工单编号不匹配" };
  const current = normalizedDetail({ ...payload, history:payload.actions }, "bug", id);
  if (current.status !== task.status || current.updated !== task.updated || task.history && JSON.stringify(current.history) !== JSON.stringify(task.history))
    return { rejected: "记录已变更：" + current.status + "。" + (current.history[0] || "") };
  if (typeof task.note !== "string" || !task.note.trim() || Buffer.byteLength(task.note) > 4096) return { rejected: "写回说明无效" };
  const comment = task.note.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\n","<br>");
  const form = new URLSearchParams({ comment });
  let path;
  if (task.operation === "comment") {
    path = `action-comment-bug-${id}.json`;
    form.set("actioncomment", comment);
  } else if (task.operation === "resolve" && record.status === "active") {
    path = `bug-resolve-${id}.json`;
    const fields = await session.request(path);
    if (!Object.hasOwn(resolutionName, task.resolution) || !Object.hasOwn(fields.builds || {}, task.build)) return { rejected:"解决方案或版本无效" };
    if (task.assignedTo !== undefined && task.assignedTo !== identity(fields.assignedTo)) return { rejected:"记录已变更：指派账号已变更" };
    form.set("resolution",task.resolution);
    form.set("resolvedBuild",task.build);
    form.set("assignedTo",identity(fields.assignedTo));
    if (task.resolution === "duplicate") {
      if (!/^[1-9]\d*$/.test(task.duplicate) || task.duplicate === id) return { rejected:"重复 Bug 编号无效" };
      form.set("duplicateBug",task.duplicate);
    }
  } else if (task.operation === "activate" && ["closed","resolved"].includes(record.status)) {
    path = `bug-activate-${id}.json`;
    form.set("assignedTo",identity(record.resolvedBy) || connection.account);
    for (const build of String(record.openedBuild || "trunk").split(",")) form.append("openedBuild[]",build);
  } else return { rejected:"当前状态不支持该操作" };
  const before = new Set(Object.values(payload.actions ?? {}).map(action => String(action.id)));
  let reply;
  try { reply = await session.submit(path,form); }
  catch (error) {
    if (error.message === "zentao_session_expired") throw error;
    // A missing reply is not permission to submit the same form again.
  }
  const after = await session.request(`bug-view-${id}.json`);
  const wanted = {comment:"commented",resolve:"resolved",activate:"activated"}[task.operation];
  const expectedStatus = {comment:record.status,resolve:"resolved",activate:"active"}[task.operation];
  if (String(after.bug?.id) === id && after.bug?.status === expectedStatus && Object.values(after.actions ?? {}).some(action =>
    action.id != null && String(action.id) && !before.has(String(action.id)) && action.action === wanted
    && identity(action.actor) === connection.account && plain(action.comment) === task.note.trim())) return { applied:true };
  if (reply?.result === "fail") return { rejected:"服务器拒绝了写回，请核对事项状态和权限" };
  throw new Error("unconfirmed_write");
}

export const zentao = {
  list: legacyList,
  async write(connection, task) {
    // Hosts may use either spelling. Never accept a conflicting target, an
    // empty grant, or another kind that happens to share the same number.
    const grants = [connection.writeId, connection.writeBug].filter(id => id !== undefined);
    if (connection.allowWrite !== true || task.kind !== "bug" || !grants.length
        || typeof task.id !== "string" || !/^[1-9]\d{0,9}$/.test(task.id)
        || grants.some(id => id !== task.id)) throw new Error("read_only");
    return writeBug(connection, task);
  },
  async get(connection, { id, kind }) {
    const session = await client(connection);
    const task = await detail(session, kind, id);
    if (kind === "bug" && task.status === "激活") {
      // Previewing choices does not grant permission to change this Bug.
      let form;
      try { form = await session.request(`bug-resolve-${number(id)}.json`); }
      catch (error) {
        // Users with view-only access can still read the original detail.
        if (error.message === "zentao_session_expired") throw error;
        return task;
      }
      const builds = Object.entries(form.builds || {}).filter(([key]) => key === "trunk" || /^[1-9]\d{0,9}$/.test(key))
        .slice(0, 100).map(([key, name]) => [key, safeText(plain(name), 128)]);
      const assignedTo = identity(form.assignedTo);
      if (builds.length && Buffer.byteLength(assignedTo) <= 128) task.resolve = { builds,
        build: builds.some(([key]) => key === "trunk") ? "trunk" : builds[0][0], assignedTo };
    }
    return task;
  },
  async lookup(connection, { id, kinds }) {
    number(id);
    if (!Array.isArray(kinds) || kinds.length === 0 || kinds.length > 3 || new Set(kinds).size !== kinds.length
        || kinds.some(kind => !Object.hasOwn(plural, kind))) throw new Error("invalid_task_kind");
    const session = await client(connection);
    return Promise.all(kinds.map(async kind => {
      try { return await detail(session, kind, id); }
      catch (error) {
        if (error.status === 403) return { issue: "denied" };
        if (error.status === 404 || error.status === 410 || error.message === "wrong_task") return { issue: "missing" };
        if (error.message === "zentao_session_expired" || error.status >= 500 || error instanceof TypeError || error.name === "TimeoutError") throw error;
        return { issue: "unknown" };
      }
    }));
  },
  async image(connection, { id, kind, image }) {
    const session = await client(connection);
    const task = await detail(session, kind, id);
    if (!task.screenshots.some(picture => picture.id === image)) throw new Error("attachment_not_on_task");
    return readImage(session, image);
  },
};

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const handlers = Object.fromEntries(Object.entries(zentao).map(([method, run]) => [method, async (...args) => {
    try {
      try { return await run(...args); }
      catch (error) {
        if (error.message !== "zentao_session_expired") throw error;
        invalidate(current);
        // An interrupted POST may already have taken effect.
        if (method === "write") throw error;
        return await run(...args);
      }
    }
    catch (error) {
      if (error.message === "zentao_session_expired") {
        invalidate(current);
        if (method === "write") throw new Error("unconfirmed_write");
        return { connectionError: "login" };
      }
      if (error.message === "zentao_login_failed") return { connectionError: "login" };
      if (error.message === "zentao_connection_unavailable" || error.status >= 500 || error instanceof TypeError || error.name === "TimeoutError") return { connectionError: "network" };
      if (error.message === "zentao_response_invalid" || error.message === "zentao_list_invalid") return { connectionError: "service" };
      throw error;
    }
  }]));
  serve({ taskSources: { zentao: handlers } });
}
