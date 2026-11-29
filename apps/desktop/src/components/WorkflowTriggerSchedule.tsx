import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { type WorkflowNode } from "../lib/canvasWorkflow";
import { nextDailyTrigger } from "../lib/workflowTriggerSchedule";
import { TRIGGER_MODES } from "./WorkflowLayerPresentation";

type Schedule = WorkflowNode["triggerSchedule"];
type DateFields = { year: number; month: number; day: number; hour: number; minute: number };

const stepPixels = 20;
const hourMs = 60 * 60_000;
const drumRows = [-2, -1, 0, 1, 2];
const localTimeHint = "按本机时间执行，需保持应用运行";
const scheduleStatuses = { armed: "待触发", fired: "已触发", missed: "已错过", failed: "启动失败" };
const pad = (value: number, digits = 2) => String(value).padStart(digits, "0");

function readDateFields(at: number, dailyAt?: string): DateFields {
  const date = new Date(at);
  const [hour, minute] = dailyAt?.split(":").map(Number) ?? [date.getHours(), date.getMinutes()];
  return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(), hour, minute };
}

function localDate({ year, month, day, hour, minute }: DateFields) {
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(hour, minute, 0, 0);
  return date;
}

function monthLength(year: number, month: number) {
  return localDate({ year, month: month + 1, day: 0, hour: 12, minute: 0 }).getDate();
}

function DragWheelDrum({ label, value, min, max, digits = 2, disabled, onCommit }: {
  label: string; value: number; min: number; max: number; digits?: number; disabled: boolean; onCommit: (value: number) => void;
}) {
  const [preview, setPreview] = useState<{ value: number; offset: number }>();
  const host = useRef<HTMLSpanElement>(null);
  const press = useRef<{ id: number; y: number; value: number; dragged: boolean; target: HTMLButtonElement } | null>(null);
  const typed = useRef("");
  const open = preview !== undefined;
  const current = preview?.value ?? value;
  const wrap = (candidate: number) => {
    const size = max - min + 1;
    return min + ((candidate - min) % size + size) % size;
  };
  function close() {
    const gesture = press.current;
    press.current = null;
    if (gesture?.target.hasPointerCapture(gesture.id)) gesture.target.releasePointerCapture(gesture.id);
    typed.current = "";
    setPreview(undefined);
  }
  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: globalThis.PointerEvent) {
      if (!host.current?.contains(event.target as Node)) close();
    }
    window.addEventListener("pointerdown", dismissOutside, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", dismissOutside, true);
      window.removeEventListener("blur", close);
    };
  }, [open]);
  useEffect(() => { if (disabled) close(); }, [disabled]);

  function commit(next: number) {
    close();
    if (!disabled) onCommit(next);
  }
  function begin(event: PointerEvent<HTMLButtonElement>) {
    if (disabled || event.button !== 0 || press.current) return;
    event.stopPropagation();
    event.currentTarget.focus({ preventScroll: true });
    press.current = { id: event.pointerId, y: event.clientY, value: current, dragged: false, target: event.currentTarget };
    event.currentTarget.setPointerCapture(event.pointerId);
    typed.current = "";
    setPreview({ value: current, offset: 0 });
  }
  function track(event: PointerEvent<HTMLButtonElement>, finished = false) {
    const gesture = press.current;
    if (disabled || !gesture || gesture.id !== event.pointerId) return;
    event.stopPropagation();
    const delta = event.clientY - gesture.y;
    gesture.dragged ||= Math.abs(delta) >= 4;
    const steps = Math.round(-delta / stepPixels);
    const next = wrap(gesture.value + steps);
    if (finished) {
      press.current = null;
      if (gesture.dragged) commit(next);
      return;
    }
    setPreview({ value: next, offset: delta + steps * stepPixels });
  }
  function handleKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      if (!open) return;
      close();
    } else if (event.key === "Enter" || event.key === " ") {
      if (open) commit(current);
      else setPreview({ value, offset: 0 });
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      typed.current = "";
      setPreview({ value: wrap(current + (event.key === "ArrowUp" ? 1 : -1)), offset: 0 });
    } else if (/^\d$/.test(event.key)) {
      typed.current = (typed.current.length === digits ? "" : typed.current) + event.key;
      const number = Number(typed.current);
      setPreview({ value: number >= min && number <= max ? number : current, offset: 0 });
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return <span ref={host} className="drag-wheel-drum" data-open={open || undefined} style={{ inlineSize: `${digits + 0.6}ch` }}>
    <button type="button" className="drag-wheel-field" aria-label={label} aria-description={pad(current, digits)} aria-expanded={open}
      disabled={disabled} onPointerDown={begin} onPointerMove={track} onPointerUp={event => track(event, true)}
      onPointerCancel={close} onLostPointerCapture={() => { if (press.current) close(); }}
      onBlur={event => { if (!host.current?.contains(event.relatedTarget)) close(); }}
      onKeyDown={handleKey} onClick={event => { if (event.detail === 0 && !open) setPreview({ value, offset: 0 }); }}>
      {pad(current, digits)}
    </button>
    {preview && <span className="drag-wheel-layer">
      <span className="drag-wheel-window">
        <span className="drag-wheel-strip" style={{ transform: `translateY(${preview.offset}px)` }}>
          {drumRows.map(offset => {
            const option = wrap(preview.value + offset), text = pad(option, digits);
            return offset === 0
              ? <span key={offset} className="drag-wheel-option is-current" aria-hidden="true">{text}</span>
              : <button key={offset} type="button" className="drag-wheel-option" tabIndex={-1} aria-label={`${label} ${text}`}
                onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }} onClick={() => commit(option)}>{text}</button>;
          })}
        </span>
      </span>
    </span>}
  </span>;
}

export function WorkflowTriggerSchedule({ schedule, mode, disabled, onChange }: {
  schedule: Schedule; mode: "daily" | "once"; disabled: boolean; onChange: (schedule: Schedule) => void;
}) {
  const [draft, setDraft] = useState(() => readDateFields(Date.now() + hourMs));
  const editedDraft = useRef(false);
  const [error, setError] = useState("");
  const daily = mode === "daily";
  const values = schedule ? readDateFields(schedule.at, schedule.dailyAt) : draft;
  const date = schedule ? new Date(schedule.at) : localDate(values);
  const clockTime = `${pad(values.hour)}:${pad(values.minute)}`;
  const scheduleLabel = daily ? `每天 ${clockTime}` : date.toLocaleString("zh-CN");
  const armed = schedule?.status === "armed";
  const ModeIcon = TRIGGER_MODES.find(entry => entry.id === mode)!.icon;

  function arm(next: DateFields, now = Date.now(), onceAt = localDate(next).getTime()) {
    const time = `${pad(next.hour)}:${pad(next.minute)}`;
    const at = daily ? nextDailyTrigger(time, now) : onceAt;
    if (!Number.isFinite(at) || at <= now) {
      setError("请选择未来的日期和时间");
      return;
    }
    setError("");
    setDraft(next);
    onChange({ id: crypto.randomUUID(), at, ...(daily ? { dailyAt: time } : {}), status: "armed" });
  }
  function change(field: keyof DateFields, value: number) {
    const next = { ...values, [field]: value };
    if (field === "month" || field === "year") next.day = Math.min(next.day, monthLength(next.year, next.month));
    if (!daily && !schedule) {
      editedDraft.current = true;
      setDraft(next);
    }
    arm(next);
  }

  return <div className="workflow-trigger-schedule" data-schedule-status={schedule?.status ?? "off"} data-invalid={!!error || undefined} title={localTimeHint}>
    <div className="workflow-trigger-watch">
      <span className="trigger-watch-icon"><ModeIcon size={17} strokeWidth={1.55} aria-hidden="true" /></span>
      <div className="trigger-watch-readout">
        <time className="trigger-schedule-semantic" dateTime={date.toISOString()} aria-label={scheduleLabel}>{scheduleLabel}</time>
        <div className="trigger-watch-time">
          <DragWheelDrum label="小时" value={values.hour} min={0} max={23} disabled={disabled} onCommit={value => change("hour", value)} />
          <span aria-hidden="true">:</span>
          <DragWheelDrum label="分钟" value={values.minute} min={0} max={59} disabled={disabled} onCommit={value => change("minute", value)} />
        </div>
        <div className="trigger-watch-meta">
          {daily ? <span>每天</span> : <div className="trigger-watch-date">
            <DragWheelDrum label="年" value={values.year} min={1} max={9999} digits={4} disabled={disabled} onCommit={value => change("year", value)} />
            <span aria-hidden="true">/</span>
            <DragWheelDrum label="月" value={values.month} min={1} max={12} disabled={disabled} onCommit={value => change("month", value)} />
            <span aria-hidden="true">/</span>
            <DragWheelDrum label="日" value={values.day} min={1} max={monthLength(values.year, values.month)} disabled={disabled} onCommit={value => change("day", value)} />
          </div>}
          <span className="workflow-schedule-status" role="status">{schedule ? scheduleStatuses[schedule.status] : "已关闭"}</span>
        </div>
      </div>
      <button type="button" role="switch" className="trigger-watch-switch" aria-checked={armed} aria-label={armed ? "取消定时" : "开启定时"}
        disabled={disabled} onPointerDown={event => event.stopPropagation()} onClick={() => {
          if (!armed) {
            const now = Date.now();
            const staleDefault = !daily && !schedule && !editedDraft.current && date.getTime() <= now;
            if (staleDefault) {
              // Keep the exact future instant when the local clock repeats an hour.
              const at = Math.floor((now + hourMs) / 60_000) * 60_000;
              arm(readDateFields(at), now, at);
            } else arm(values, now);
            return;
          }
          editedDraft.current = true;
          setDraft(values);
          setError("");
          onChange(undefined);
        }}><span aria-hidden="true" /></button>
    </div>
    {error && <p className="workflow-schedule-error" role="alert">{error}</p>}
  </div>;
}
