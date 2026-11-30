import assert from "node:assert/strict";

export async function verifyChatSequenceTools(q, user, other) {
  const hash = "c".repeat(64);
  const [job] = await q("select * from begin_chat_sequence_turn($1,'sequence-auth',$2,'fixture/req',1000000000,100,true,'c-sequence')", [user,hash]);
  assert.equal(job.video_sequence_tools,true);
  await q("select * from enqueue_chat_completion($1,$2,true)", [job.id,hash]);
  const [lease] = await q("select * from claim_chat_session_turn('sequence-worker')");
  assert.equal(lease.id,job.id);
  const call = (name,args) => q("select poll_chat_named_tool($1,$2,'s',$3::jsonb,$4) reply", [job.id,lease.lease_id,JSON.stringify(args),name]);
  const args = {queries:["热茶"]};
  const parallel = await Promise.all([call("search_library_video_segments",args),call("search_library_video_segments",args)]);
  assert.ok(parallel.every(rows=>rows[0].reply.active));
  assert.equal((await q("select pending_tool->>'name' n from chat_completion_jobs where id=$1",[job.id]))[0].n,"search_library_video_segments");
  await assert.rejects(()=>call("edit_canvas_sequence",args),/conflict/);
  await assert.rejects(()=>q("select poll_chat_dsh($1,$2,'s',$3)",[job.id,lease.lease_id,args]),/conflict/);
  const result = {success:true,tool:"search_library_video_segments",hits:[]};
  const ack = async(owner,receipt) => (await q("select ack_chat_dsh($1,$2,'s',$3) ok",[owner,job.id,receipt]))[0].ok;
  assert.equal(await ack(other,result),false);
  assert.equal(await ack(user,{success:true,created_count:0}),false);
  assert.deepEqual(await Promise.all([ack(user,result),ack(user,result)]),[true,true]);
  assert.deepEqual((await call("search_library_video_segments",args))[0].reply.result,result);
  await assert.rejects(()=>call("get_canvas_sequence",args),/conflict/);
  await assert.rejects(()=>q("select poll_chat_dsh($1,$2,'s',null)",[job.id,lease.lease_id]),/conflict/);
  assert.deepEqual((await q("select poll_chat_named_tool($1,$2,'s',null,'search_library_video_segments') r",[job.id,lease.lease_id]))[0].r.result,result);
  const foreign = await q("select poll_chat_named_tool($1,gen_random_uuid(),'s',$2,'search_library_video_segments') reply",[job.id,args]);
  assert.deepEqual(foreign[0].reply,{active:false});
  await q("select * from finish_chat_completion($1,$2,'succeeded',$3,null)",[job.id,lease.lease_id,{message:{role:"assistant",content:"ok"},usage:{input_tokens:1,output_tokens:1},model:"fixture"}]);
  const [privateRpc] = await q("select has_function_privilege('authenticated','poll_chat_named_tool(uuid,uuid,text,jsonb,text)','execute') ok");
  assert.equal(privateRpc.ok,false);
  console.log("sequence RPC: frame-scoped job, named pending tool, lease, owner, legacy call conflict and exact replay passed");
}
