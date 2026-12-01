// Run with the local PostgreSQL bin directory and the pg client entry point.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [bin, driver] = process.argv.slice(2);
  const child = spawnSync(process.execPath, [
    fileURLToPath(new URL("./text-job-upload-db.test.mjs", import.meta.url)), bin, driver, "--video-usage-billing",
  ], { stdio: "inherit" });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
}

export async function verifyVideoUsageBilling(q, rival, dir) {
  for (const file of [
    "0097_h3_text_continuation_settlement.sql", "0100_library_visual_catalog.sql", "0101_library_visual_jobs.sql",
    "0102_seedream55_layers.sql", "0103_library_video_shots.sql", "0104_library_shot_pilot.sql",
    "0105_chat_video_sequence_tools.sql", "0106_video_services_usage_billing.sql",
  ]) {
    await q(readFileSync(join(dir, file), "utf8"));
  }
  const user = randomUUID();
  const other = randomUUID();
  const key = prefix => prefix + randomUUID();
  const hash = "a".repeat(64);
  const rates = { input: 25600, cached: 5120, output: 86400 };
  await q("insert into auth.users(id) values($1),($2)", [user, other]);
  await q("select ensure_daily_credits($1,0)", [user]);
  const exact = async () => BigInt((await q("select coalesce(daily + sub + topup,0) as n from wallet_balances_milli where user_id=$1", [user]))[0].n);
  const initial = await exact();
  const response = async (sql, args, conn) => (await q(sql, args, conn))[0].v;
  const speech = (id, credits = 26, pilot = false) => response(
    "select begin_file_speech_upload($1,$2,$3,$4,100,1000000000,100,3600000,$5) v", [user,id,hash,credits,pilot],
  );
  const visual = (parent, segment, start, end, duration, credits, enabled = true) => response(
    "select begin_library_visual_segment($1,$2,$3,$4,$5,$6,20261201,$7,100,1000000000,100) v",
    [user,parent,segment,hash,{ start_ms:start,end_ms:end,source_duration_ms:duration },credits,enabled],
  );
  const control = (action, id = null, lease = null, text = null, receipt = null) => response(
    "select control_library_visual_segment($1,$2,$3,$4,$5,$6) v", [action,id,user,lease,text,receipt],
  );
  const textTag = (id, enabled = true, conn = undefined, version = 20261201, input = hash) => response(
    "select begin_video_text_tag_request($1,$2,$3,1,$4,$5,100,1000000000,100) v", [user,id,input,version,enabled],conn,
  );
  const finishTag = (id, status, result = null, receipt = null, owner = user) => response(
    "select to_jsonb(finish_video_text_tag_request($1,$2,$3,$4,$5,null)) v", [owner,id,status,result,receipt],
  );
  const vkey = () => key("library-visual:");
  const skey = key("file-speech:");
  const tkey = key("tag-");
  const parent = vkey();
  const head = vkey();
  const tail = vkey();
  const receipt = (prompt, cached, completion) => ({ usage: { prompt_tokens:prompt,completion_tokens:completion,
    prompt_tokens_details:{cached_tokens:cached} } });
  const billing = await q("select service,active,unit_cost,pricing_version,parameters from service_costs where pricing_version=20261201 order by service");
  assert.deepEqual(billing.map(row => [row.service,row.active,row.unit_cost,row.parameters.pricing_ready]), [
    ["library_file_speech",false,26,false], ["library_video_analysis",false,12,false], ["library_video_text_tags",false,1,false],
  ]);
  assert.deepEqual(billing[2].parameters.rates_nano,rates);
  await assert.rejects(speech(skey), e => e.detail === "price_unavailable");
  await assert.rejects(visual(parent,head,0,7200000,7205000,25), e => e.detail === "price_unavailable");
  await assert.rejects(textTag(tkey), e => e.detail === "price_unavailable");
  assert.equal(await exact(), initial);

  // Grant only inside the disposable database. The migration's defaults were checked above.
  await q("update service_costs set active=true,parameters=parameters||'{\"pricing_ready\":true}' where pricing_version=20261201");
  await assert.rejects(speech(skey,26,null), e => e.detail === "file_speech_closed");
  await assert.rejects(visual(parent,head,0,7200000,7205000,25,false), e => e.detail === "library_visual_closed");
  await assert.rejects(textTag(tkey,false), e => e.detail === "video_text_closed");
  await assert.rejects(speech(skey,25), e => e.detail === "stale_quote");
  await assert.rejects(textTag(tkey,true,undefined,1), e => e.detail === "stale_quote");
  const s = await speech(skey);
  assert.equal(await exact(), initial - 26000n);
  const lease = randomUUID();
  await q("update understand_jobs set status='leased',lease_id=$2,lease_owner='fixture',lease_expires_at=now()+interval '90 seconds' where id=$1",[s.id,lease]);
  await q("select mark_understand_job_submitted($1,$2,3500000)",[s.id,lease]);
  const finishSpeech = status => response(
    "select to_jsonb(complete_understand_job($1,$2,$3,'{}',null,null,true)) v",[s.id,lease,status],
  );
  assert.equal((await finishSpeech("succeeded")).actual_milli,24889);
  assert.equal((await finishSpeech("succeeded")).provider_receipt.actual_duration_ms,3500000);
  assert.equal(await exact(), initial - 24889n);
  assert.equal((await speech(skey,26,null)).actual_milli,24889);
  const replay = await q("select actual_milli::int,refund_milli::int from settle_milli_hold($1,0)",[s.hold_id]);
  assert.deepEqual(replay,[{ actual_milli:24889,refund_milli:1111 }]);
  const failedSpeech = await speech(key("file-speech:"));
  await q("update understand_jobs set status='leased',lease_id=$2,lease_owner='fixture',lease_expires_at=now()+interval '90 seconds' where id=$1",[failedSpeech.id,lease]);
  await q("select complete_understand_job($1,$2,'failed',null,'failed',null,true)",[failedSpeech.id,lease]);
  assert.equal(await exact(), initial - 24889n);

  const first = await visual(parent,head,0,7200000,7205000,25);
  assert.equal(await exact(), initial - 49889n);
  const leaseVisual = async segment => {
    await control("commit",segment);
    const leased = await control("claim");
    assert.equal(leased.id,segment);
    await control("submitted",segment,leased.lease_id);
    return leased.lease_id;
  };
  const h = await leaseVisual(first.segment.id);
  await assert.rejects(control("finish",first.segment.id,h,"visual",{usage:{prompt_tokens:1}}), e => e.code === "22023");
  assert.equal((await control("finish",first.segment.id,h,"visual",receipt(1000,300,100))).parent.actual_milli,null);
  // New tasks close and the live catalogue changes while the parent continues at its frozen rates.
  await q("update service_costs set active=false,parameters=jsonb_set(parameters,'{rates_nano,input}','1') where service='library_video_analysis'");
  const last = await visual(parent,tail,7200000,7205000,7205000,25,false);
  const v = await leaseVisual(last.segment.id);
  const finishVisual = () => control("finish",last.segment.id,v,"tail",receipt(200,999,50));
  const complete = await finishVisual();
  assert.equal(complete.parent.actual_milli,34);
  assert.deepEqual(complete.parent.usage_summary,{prompt_tokens:1200,cached_tokens:500,completion_tokens:150});
  assert.equal((await finishVisual()).parent.actual_milli,34);
  assert.equal(await exact(), initial - 24923n);
  await q("update service_costs set active=true where service='library_video_analysis'");
  const failedVisual = await visual(vkey(),vkey(),0,1000,1000,1);
  await control("fail",failedVisual.segment.id,await leaseVisual(failedVisual.segment.id));
  assert.equal(await exact(), initial - 24923n);

  const claims = await Promise.all([textTag(tkey),textTag(tkey,true,rival)]);
  assert.deepEqual(claims.map(value => value.claimed).sort(),[false,true]);
  assert.equal(claims[0].request.id,claims[1].request.id);
  const tid = claims[0].request.id;
  await assert.rejects(textTag(tkey,true,undefined,20261201,"b".repeat(64)),e => e.detail === "manifest_conflict");
  await assert.rejects(finishTag(tid,"failed",null,null,other), e => e.code === "P0002");
  const result = {matched_label_ids:["label1"]};
  assert.equal((await finishTag(tid,"succeeded",result,receipt(1000,300,200))).actual_milli,37);
  assert.equal((await finishTag(tid,"succeeded",result,receipt(8,0,1))).actual_milli,37);
  assert.equal((await textTag(tkey,false)).request.actual_milli,37);
  assert.equal(await exact(), initial - 24960n);
  const failed = await textTag(key("fail-"));
  assert.equal((await finishTag(failed.request.id,"failed")).status,"failed");
  assert.equal((await finishTag(failed.request.id,"failed")).status,"failed");
  assert.equal(await exact(), initial - 24960n);
  const lostKey = key("lost-");
  const lost = await textTag(lostKey);
  await q("update credit_holds set expires_at=now()-interval '1 second' where id=$1",[lost.request.hold_id]);
  assert.equal(await response("select reconcile_video_text_tag_requests() v"),1);
  assert.equal(await response("select reconcile_video_text_tag_requests() v"),0);
  assert.equal((await textTag(lostKey,false)).request.status,"failed");
  assert.equal(await exact(), initial - 24960n);

  const walletUser = randomUUID();
  await q("insert into auth.users(id) values($1)",[walletUser]);
  await q("update credit_lots set remaining_amount=0,expires_at=now()-interval '1 second' where user_id=$1",[walletUser]);
  await q(`insert into credit_lots(user_id,bucket,source_key,original_amount,remaining_amount,expires_at) values
    ($1,'daily','first',1,1,now()+interval '1 hour'),($1,'sub','last',2,2,now()+interval '2 hours')`,[walletUser]);
  const hold = await response("select reserve_video_usage_credits($1,'test',3,20261201,now()+interval '1 hour','library_file_speech','{}') v",[walletUser]);
  const settle = (amount, conn) => q("select actual_amount,actual_milli::int,refund_milli::int from settle_milli_hold($1,$2)", [hold,amount],conn);
  assert.deepEqual(await Promise.all([settle(450),settle(450,rival)]), Array(2).fill([{actual_amount:1,actual_milli:450,refund_milli:2550}]));
  assert.deepEqual(await q("select source_key,remaining_amount,remaining_milli from credit_lots where user_id=$1 and expires_at>now() order by source_key",[walletUser]),[
    {source_key:"first",remaining_amount:0,remaining_milli:550},{source_key:"last",remaining_amount:2,remaining_milli:0},
  ]);
  const access = (await q(`select
    has_function_privilege('authenticated','settle_milli_hold(uuid,bigint,text)','execute') as authenticated,
    has_function_privilege('anon','begin_video_text_tag_request(uuid,text,text,integer,integer,boolean,numeric,bigint,integer)','execute') as anon,
    has_function_privilege('service_role','settle_milli_hold(uuid,bigint,text)','execute') as service,
    has_table_privilege('authenticated','video_text_tag_requests','select') as read`))[0];
  assert.deepEqual(access,{ authenticated:false,anon:false,service:true,read:false });
  console.log("0106: all three admission gates, metered settlements, original lots, concurrent replay, frozen rates, failure refund and permissions passed");
}
