// 组合入口：同一受限部署内的多个消费循环（G0 生图 + understand 队列；A2 Agent Run 同向扩展）。
// 各循环按其 CONTROL_URL 是否配置启用，互不阻塞；任一循环 fatal 不拖垮其它循环。
import { configFromEnv as generationConfigFromEnv, runGenerationWorker } from "./cloud-generation/runtime.ts";
import { configFromEnv as understandConfigFromEnv, runUnderstandWorker } from "./cloud-understand/runtime.ts";
import { configFromEnv as visualConfigFromEnv, runVisualProfileWorker } from "./cloud-visual/runtime.ts";
import { runControlledAgentWorker } from "./cloud-agent/main.ts";
import { runChatWorker } from "./cloud-chat/runtime.ts";
import { startSeedanceResolutionAudit } from "./cloud-generation/seedance-resolution-audit.ts";

let loops = 0;

function fatal(event: string): (error: unknown) => void {
  return (error: unknown) => {
    const code = error instanceof Error ? error.message : "worker_failed";
    console.error(JSON.stringify({ event, error: code }));
    process.exitCode = 1;
  };
}

if (process.env.GENERATION_CONTROL_URL?.trim()) {
  loops += 1;
  startSeedanceResolutionAudit();
  runGenerationWorker(generationConfigFromEnv(process.env)).catch(fatal("generation_worker_fatal"));
}

if (process.env.UNDERSTAND_CONTROL_URL?.trim()) {
  loops += 1;
  runUnderstandWorker(understandConfigFromEnv({ UNDERSTAND_CONCURRENCY: "4", ...process.env })).catch(fatal("understand_worker_fatal"));
}

if (process.env.AGENT_CONTROL_URL?.trim()) {
  loops += 1;
  runControlledAgentWorker(process.env).catch(fatal("agent_worker_fatal"));
}

if (process.env.VISUAL_PROFILE_CONTROL_URL?.trim()) {
  loops += 1;
  runVisualProfileWorker(visualConfigFromEnv(process.env)).catch(fatal("visual_worker_fatal"));
}

if (process.env.CHAT_CONTROL_URL?.trim()) {
  loops += 1;
  runChatWorker(process.env).catch(fatal("chat_worker_fatal"));
}

if (!loops) {
  console.error(JSON.stringify({ event: "worker_noop", error: "GENERATION_CONTROL_URL/UNDERSTAND_CONTROL_URL/AGENT_CONTROL_URL/VISUAL_PROFILE_CONTROL_URL_missing" }));
  process.exitCode = 1;
}
