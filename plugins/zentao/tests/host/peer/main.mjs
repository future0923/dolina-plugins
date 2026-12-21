import { serve } from "./sdk.mjs";

// Companion Worker for an offline cross-source confirmation test.
const ticket = ({fields}) => ({
  kind: "incident", id: "42", title: "模拟事件", status: "待处理",
  fields: [["团队", fields.team]], updated: "v1"
});
serve({taskSources:{incidents:{
  list: async connection => [ticket(connection)],
  get: async (connection, {kind,id}) =>
    kind === "incident" && id === "42" ? ticket(connection) : {issue:"missing"},
  lookup: async (connection, {kinds,id}) =>
    kinds.map(kind => kind === "incident" && id === "42" ? ticket(connection) : {issue:"missing"}),
  async write(connection, task) {
    if (connection.allowWrite && connection.writeId === "42" && task.id === "42" &&
        task.kind === "incident" && task.operation === "handoff" && task.fields.ownerId === "7" &&
        task.note === "移交" && task.status === "待处理" && task.updated === "v1") return {applied:true};
    return {rejected:"模拟请求不符"};
  }
}}});
