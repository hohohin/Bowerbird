import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const schemas = JSON.parse(readFileSync(new URL("../../cloud/supabase/functions/_shared/chat-video-sequence-tools.json",import.meta.url),"utf8"));
test("sequence schemas use turn candidate handles and separate read, write and generation", () => {
  assert.deepEqual(schemas.map(t=>t.name),["search_library_video_segments","assemble_video_sequence","get_canvas_sequence","edit_canvas_sequence"]);
  for (const tool of schemas) assert.equal(tool.inputSchema.additionalProperties,false);
  const search = schemas[0].inputSchema.properties;
  assert.equal(search.limit.maximum,30);
  assert.ok(!("scope" in search) && !("folderId" in search));
  const clips=schemas[1].inputSchema.properties.clips;
  assert.equal(clips.maxItems,30);
  assert.equal(clips.items.properties.altTakes.maxItems,3);
  assert.ok("candidate" in clips.items.properties);
  assert.ok(!JSON.stringify(schemas).includes('"runCard"'));
  assert.ok(!JSON.stringify(schemas).includes('"assetId"'));
  assert.deepEqual(schemas[3].inputSchema.required,["sequenceId","slotId","expectedRevision","action"]);
});

test("local DSH presets register, restrict and invoke the current turn callback", async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "sequence-preset-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state.json");
  const card = { name: "create_canvas_cards", inputSchema: {} };
  const connection = { endpoint: "http://127.0.0.1:1/sequence-tools", token: "fixture", session: "turn-one" };
  writeFileSync(state, JSON.stringify({ "turn-one": connection, old: { ...connection, endpoint: "http://127.0.0.1:1/cards" } }));
  const replies = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    replies.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ success: true, hits: [] }) };
  });
  for (const profile of [false, true]) {
    const file = profile ? "local_chat_dsh_profile_tool" : "local_chat_dsh_tool";
    const template = readFileSync(new URL("../src-tauri/src/commands/" + file + ".mjs",import.meta.url), "utf8");
    const module = profile
      ? template.replace("__STATE__", JSON.stringify(state)).replace("__TOOL__", JSON.stringify(card)).replace("__SEQUENCES__", JSON.stringify(schemas))
      : "const connection=" + JSON.stringify(connection) + ",cardTool=" + JSON.stringify(card) + ",sequenceTools=" + JSON.stringify(schemas) + ";\n" + template;
    const registry = new Map();
    let created;
    const plugin = await import("data:text/javascript;base64," + Buffer.from(module).toString("base64"));
    plugin.apply({ tools: { presentAs() {}, register(tool) { registry.set(tool.name,tool); } }, on(_name, handler) { created = handler; } });
    const permitted = [];
    created({ agent: { id: "turn-one", ctx: { tools: { restrict({allow}) { permitted.push(...allow); } } } } });
    for (const {name} of schemas) assert.ok(permitted.includes(name));
    const tool = registry.get("search_library_video_segments");
    const args = { queries: ["热茶"] };
    assert.deepEqual(await tool.execute(args, { agent: { id: "turn-one" }, callId: "call" }), { success: true, hits: [] });
    assert.deepEqual(replies.at(-1), { sessionId: "turn-one", callId: "call", arguments: args, name: tool.name });
    await assert.rejects(tool.execute(args, { agent: { id: "old" }, callId: "call" }), /different chat turn/);
  }
  assert.equal(replies.length,2);
});
