export function generationStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    saved: "已保存",
    created: "等待生成",
    pending: "等待生成",
    queued: "排队中",
    running: "生成中",
    querying: "正在查询结果",
    done: "已完成",
    succeeded: "已完成",
    failed: "生成失败",
    cancelled: "已取消",
    canceled: "已取消",
    interrupted: "生成已中断",
  };
  return labels[status] ?? "正在确认生成状态";
}
