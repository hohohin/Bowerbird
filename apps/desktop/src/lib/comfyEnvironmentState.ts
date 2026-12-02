import { useMemo, useSyncExternalStore } from "react";
import {
  colabCancel, colabCreateRuntime, colabReleaseRuntime, colabSetIdleMinutes, colabStartAuthorization,
  colabStatus, colabUnlink, comfyEnvironment,
  type ColabGpu, type ColabIdleMinutes, type ColabStatus, type ComfyEnvironment, type ComfyEnvironmentMode, type ComputeTarget,
} from "./comfyVideo";
import { COLAB_COMPUTE_ENABLED } from "./featureFlags";
import { colabErrorMessage, userErrorMessage } from "./userError";
import { useStore } from "../store";

type Snapshot = { environment?: ComfyEnvironment; error: string; checking: boolean; acting: boolean; canCancel: boolean; cancelling: boolean };
type Action = "select_existing" | "install" | "prepare" | "driver" | "cancel";
type Listener = () => void;
const initial: Snapshot = { error: "", checking: true, acting: false, canCancel: false, cancelling: false };
const refreshInterval = 5000;
const checks = new Map<string, EnvironmentCheck>();
let focusTimer: number | undefined;
let lastFocus = -Infinity;
let operation: EnvironmentCheck | undefined;
let operationVersion = 0;
let pollTimer: number | undefined;
let stopWatchingAccount: (() => void) | undefined;

const preparing = (state?: ComfyEnvironment) => state?.phase === "installing" || state?.phase === "starting";
const accountScope = ({ cloudAuth }: ReturnType<typeof useStore.getState>) => cloudAuth?.logged_in ? cloudAuth.user_id ?? "" : "";
function scheduleFocus() {
  window.clearTimeout(focusTimer);
  focusTimer = window.setTimeout(() => {
    if (operation) return;
    lastFocus = performance.now();
    for (const check of checks.values()) if (check.listeners.size) void check.refresh(true);
  }, Math.max(250, refreshInterval + lastFocus - performance.now()));
}

function publishOperation() {
  for (const check of checks.values()) check.publish();
}

function beginOperation(check: EnvironmentCheck) {
  operation = check;
  const version = ++operationVersion;
  stopWatchingAccount = useStore.subscribe(state => {
    if (accountScope(state) !== check.scope) finishOperation(check);
  });
  return version;
}

function finishOperation(check: EnvironmentCheck) {
  if (operation !== check) return;
  const refreshRelated = check.wasPreparing || check.selectionChanged;
  window.clearTimeout(pollTimer);
  stopWatchingAccount?.();
  stopWatchingAccount = undefined;
  operation = undefined;
  operationVersion++;
  check.wasPreparing = false;
  check.selectionChanged = false;
  check.cancelling = false;
  publishOperation();
  if (refreshRelated && accountScope(useStore.getState()) === check.scope) for (const other of checks.values()) {
    if (other !== check && other.family === check.family && other.scope === check.scope) {
      other.checkedAt = -Infinity;
      if (other.listeners.size) void other.refresh(true);
    }
  }
}

function pollOperation(check: EnvironmentCheck) {
  const version = operationVersion;
  window.clearTimeout(pollTimer);
  pollTimer = window.setTimeout(async () => {
    if (version !== operationVersion) return;
    try {
      const state = await comfyEnvironment("status", check.endpoint, undefined, undefined, check.mode);
      if (version !== operationVersion) return;
      check.update({ environment: state, error: "" });
      if (!preparing(state)) { finishOperation(check); return; }
    } catch (error) {
      if (version !== operationVersion) return;
      check.update({ error: String(error) });
    }
    pollOperation(check);
  }, 1000);
}

class EnvironmentCheck {
  readonly family;
  readonly listeners = new Set<Listener>();
  readonly createdAt = performance.now();
  checkedAt = -Infinity;
  wasPreparing = false;
  selectionChanged = false;
  cancelling = false;
  private revision = 0;
  private state = initial;
  private snapshot = initial;
  constructor(readonly scope: string, readonly mode: ComfyEnvironmentMode, readonly endpoint: string, readonly directory?: string) {
    this.family = mode === "image" || mode === "edit" ? "image" : "video";
  }

  getSnapshot = () => this.snapshot;
  subscribe = (listener: Listener) => {
    if (![...checks.values()].some(check => check.listeners.size)) window.addEventListener("focus", scheduleFocus);
    this.listeners.add(listener);
    void this.refresh();
    return () => {
      this.listeners.delete(listener);
      if ([...checks.values()].some(check => check.listeners.size)) return;
      window.removeEventListener("focus", scheduleFocus);
      window.clearTimeout(focusTimer);
      lastFocus = -Infinity;
    };
  };

  publish() {
    const active = operation?.scope === this.scope ? operation : undefined;
    const related = active?.family === this.family ? active : undefined;
    const progress = related && related !== this && preparing(related.state.environment) ? related.state.environment : undefined;
    const snapshot = {
      environment: progress || this.state.environment,
      error: progress ? related?.state.error ?? "" : this.state.error,
      checking: !related && this.state.checking,
      acting: !!active && !progress,
      canCancel: !!related && preparing(related.state.environment),
      cancelling: related?.cancelling ?? false,
    };
    const previous = this.snapshot;
    if (previous.environment === snapshot.environment && previous.error === snapshot.error &&
        previous.checking === snapshot.checking && previous.acting === snapshot.acting &&
        previous.canCancel === snapshot.canCancel && previous.cancelling === snapshot.cancelling) return;
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }

  update(patch: Partial<Snapshot>) {
    this.state = { ...this.state, ...patch };
    if (operation === this) publishOperation();
    else this.publish();
  }

  refresh = async (force = false) => {
    if (operation?.family === this.family && operation.scope === this.scope) return;
    if (Number.isFinite(this.checkedAt) && (this.state.checking || (!force && performance.now() - this.checkedAt < refreshInterval))) return;
    this.checkedAt = performance.now();
    const revision = ++this.revision;
    this.update({ checking: true });
    try {
      const environment = await comfyEnvironment("detect", this.endpoint, this.directory, undefined, this.mode, "local");
      if (revision !== this.revision) return;
      this.update({ environment, error: "", checking: false });
      if (!operation && accountScope(useStore.getState()) === this.scope && preparing(environment)) {
        beginOperation(this);
        this.wasPreparing = true;
        publishOperation();
        pollOperation(this);
      }
    } catch (error) {
      if (revision === this.revision) this.update({ error: String(error), checking: false });
    }
  };

  async run(action: Action, existingDirectory?: string, openDriver?: (url: string) => Promise<void>) {
    if (action === "cancel") {
      const owner = operation;
      if (!owner || owner.scope !== this.scope || owner.family !== this.family || owner.cancelling
        || accountScope(useStore.getState()) !== this.scope || !preparing(owner.state.environment)) return;
      const version = operationVersion;
      owner.cancelling = true;
      owner.update({ error: "" });
      try {
        // Different modes can show the same progress. Native cancellation belongs to the mode that started it.
        await comfyEnvironment("cancel", owner.endpoint, owner.directory, undefined, owner.mode);
      } catch (error) {
        if (version !== operationVersion) return;
        owner.cancelling = false;
        owner.update({ error: userErrorMessage(error, "暂时无法取消本机环境操作，请重试。") });
      }
      return;
    }
    if (operation || accountScope(useStore.getState()) !== this.scope) return;
    const version = beginOperation(this);
    ++this.revision;
    this.update({ error: "", checking: false });
    try {
      const state = await comfyEnvironment(action, this.endpoint, this.directory, existingDirectory, this.mode);
      if (version !== operationVersion) return;
      this.checkedAt = performance.now();
      this.selectionChanged = action === "select_existing";
      this.update({ environment: state });
      if (preparing(state)) {
        this.wasPreparing = true;
        pollOperation(this);
        return;
      }
      if (action === "driver" && state.driverDownload) await openDriver?.(state.driverDownload.url);
    } catch (error) {
      if (version !== operationVersion) return;
      const previous = this.state.environment;
      if (previous && action !== "select_existing") {
        this.update({ environment: { ...previous, phase: "failed", message: String(error) } });
      } else this.update({ error: String(error) });
    } finally {
      if (version === operationVersion && !this.wasPreparing) finishOperation(this);
    }
  }
}

export function useComfyEnvironment(mode: ComfyEnvironmentMode, endpoint: string, directory?: string, paused = false) {
  const scope = useStore(accountScope);
  const check = useMemo(() => {
    const key = JSON.stringify([scope, mode, endpoint, directory]);
    let existing = checks.get(key);
    if (!existing) {
      for (const [oldKey, old] of checks) {
        if (old !== operation && !old.listeners.size &&
            performance.now() - Math.max(old.createdAt, old.checkedAt) > refreshInterval) checks.delete(oldKey);
      }
      existing = new EnvironmentCheck(scope, mode, endpoint, directory);
      checks.set(key, existing);
      existing.publish();
    }
    return existing;
  }, [scope, mode, endpoint, directory]);
  return { ...useSyncExternalStore(paused ? inactiveSubscription : check.subscribe, check.getSnapshot), check };
}

const inactiveSubscription = () => () => {};

type ColabOperation = "authorization" | "start" | "cancel" | "release" | "unlink" | "idle";
type GpuPreference = { gpu: ColabGpu; enabled: boolean };
const defaultGpuPreferences: readonly GpuPreference[] = [
  { gpu: "G4", enabled: true },
  { gpu: "A100", enabled: true },
  { gpu: "L4", enabled: true },
  { gpu: "T4", enabled: false },
];
const gpuPreferencesKey = (userId: string) => `bowerbird.colab.gpuPreferences:${userId}`;

function loadGpuPreferences(userId: string): readonly GpuPreference[] {
  if (!userId) return defaultGpuPreferences;
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(gpuPreferencesKey(userId)) ?? "null");
    if (!Array.isArray(saved)) return defaultGpuPreferences;
    const preferences: GpuPreference[] = [];
    for (const entry of saved) {
      if (typeof entry !== "object" || entry === null) continue;
      const { gpu, enabled } = entry as { gpu?: unknown; enabled?: unknown };
      if (typeof enabled !== "boolean") continue;
      const defaults = defaultGpuPreferences.find(item => item.gpu === gpu);
      if (defaults && !preferences.some(item => item.gpu === defaults.gpu)) {
        preferences.push({ gpu: defaults.gpu, enabled });
      }
    }
    return [...preferences, ...defaultGpuPreferences.filter(item => !preferences.some(saved => saved.gpu === item.gpu))];
  } catch {
    return defaultGpuPreferences;
  }
}

type ColabSnapshot = {
  target: ComputeTarget;
  status?: ColabStatus;
  operation?: ColabOperation;
  gpuPreferences: readonly GpuPreference[];
  error: string;
  cancelling: boolean;
};
const initialColab: ColabSnapshot = {
  target: "local", status: undefined, operation: undefined, gpuPreferences: defaultGpuPreferences, error: "", cancelling: false,
};
const colabListeners = new Set<Listener>();
let colabSnapshot = initialColab;
let colabScope = "";
let colabEligibilityKey = "";
let colabVersion = 0;
let colabRead: Promise<unknown> | undefined;
let colabTimer: number | undefined;
let unsubscribeColabAccount: (() => void) | undefined;

function publishColab(patch: Partial<ColabSnapshot>) {
  colabSnapshot = { ...colabSnapshot, ...patch };
  for (const listener of colabListeners) listener();
}

function visibleGpuPreferences(snapshot = colabSnapshot) {
  return snapshot.gpuPreferences.filter(item => snapshot.status?.eligible_gpus.includes(item.gpu));
}

function selectedGpuOrder(preferences: readonly GpuPreference[]) {
  return preferences.filter(item => item.enabled).map(item => item.gpu);
}

function saveGpuPreferences(gpuPreferences: GpuPreference[]) {
  if (colabScope) {
    try {
      window.localStorage.setItem(gpuPreferencesKey(colabScope), JSON.stringify(gpuPreferences));
    } catch {
      // Retain the in-memory preferences when storage is unavailable.
    }
  }
  publishColab({ gpuPreferences, error: "" });
}

function colabAccountEligible(state = useStore.getState()) {
  const { cloudAuth, cloudEntitlement } = state;
  return cloudAuth?.logged_in === true
    && !!cloudAuth.user_id
    && cloudEntitlement?.user_id === cloudAuth.user_id
    && cloudEntitlement?.is_test_account === true
    && cloudEntitlement?.offline_state === "fresh";
}

function reconcileColabAccount(state = useStore.getState()) {
  const scope = accountScope(state);
  const entitlement = state.cloudEntitlement;
  const eligibilityKey = JSON.stringify([entitlement?.user_id, entitlement?.is_test_account, entitlement?.offline_state]);
  if (scope === colabScope && eligibilityKey === colabEligibilityKey) return false;
  const sameAccount = scope === colabScope;
  colabScope = scope;
  colabEligibilityKey = eligibilityKey;
  colabVersion++;
  colabRead = undefined;
  const { status, target, gpuPreferences } = colabSnapshot;
  publishColab({
    ...initialColab,
    gpuPreferences: sameAccount ? gpuPreferences : loadGpuPreferences(scope),
    ...(sameAccount && status?.managed ? { target, status: { ...status, enabled: false } } : {}),
  });
  return true;
}

function colabCanStart(status = colabSnapshot.status) {
  return COLAB_COMPUTE_ENABLED && colabAccountEligible() && status?.enabled === true;
}

export function selectedH3ComputeTarget(): ComputeTarget {
  reconcileColabAccount();
  return colabCanStart() ? colabSnapshot.target : "local";
}

async function refreshColab() {
  reconcileColabAccount();
  if (colabRead) return colabRead;
  const version = colabVersion;
  const request = colabStatus().then(status => {
    if (version !== colabVersion || !status || typeof status.enabled !== "boolean") return;
    const previous = colabSnapshot;
    const target = !colabCanStart(status) && !status.managed ? "local" : previous.target;
    if (target === previous.target && JSON.stringify(status) === JSON.stringify(previous.status)) return;

    const previousGpus = previous.status?.eligible_gpus;
    const sameGpus = previousGpus?.length === status.eligible_gpus.length
      && previousGpus.every((eligible, index) => eligible === status.eligible_gpus[index]);
    publishColab({ status: sameGpus ? { ...status, eligible_gpus: previousGpus } : status, target });
  }).catch(() => {
    // Old Local-only hosts may not have the command.
  }).finally(() => {
    if (colabRead === request) colabRead = undefined;
  });
  colabRead = request;
  return request;
}

function subscribeColab(listener: Listener) {
  const first = !colabListeners.size;
  if (first) {
    unsubscribeColabAccount = useStore.subscribe((state, previous) => {
      if (reconcileColabAccount(state)) {
        void refreshColab();
      } else if (COLAB_COMPUTE_ENABLED && colabAccountEligible(state)
          && state.cloudEntitlement?.issued_at !== previous.cloudEntitlement?.issued_at) {
        // A fresh disk snapshot and an online refresh can have the same eligibility fields.
        const version = colabVersion;
        if (colabRead) {
          void colabRead.then(() => {
            if (version === colabVersion && colabListeners.size) void refreshColab();
          });
        } else void refreshColab();
      }
    });
    colabTimer = window.setInterval(() => {
      if (colabCanStart() || colabSnapshot.status?.managed) void refreshColab();
    }, 1000);
  }
  colabListeners.add(listener);
  if (first || !colabSnapshot.status) void refreshColab();
  return () => {
    colabListeners.delete(listener);
    if (colabListeners.size) return;
    window.clearInterval(colabTimer);
    unsubscribeColabAccount?.();
    unsubscribeColabAccount = undefined;
  };
}

export const colabEnvironment = {
  refresh: refreshColab,
  select(target: ComputeTarget) {
    reconcileColabAccount();
    if (target === "colab" && !colabCanStart() && !colabSnapshot.status?.managed) return;
    publishColab({ target, error: "" });
  },
  toggleGpu(gpu: ColabGpu) {
    reconcileColabAccount();
    if (!colabSnapshot.status?.eligible_gpus.includes(gpu)) return;
    saveGpuPreferences(colabSnapshot.gpuPreferences.map(item => item.gpu === gpu ? { ...item, enabled: !item.enabled } : item));
  },
  moveGpu(gpu: ColabGpu, direction: "up" | "down") {
    reconcileColabAccount();
    const visible = visibleGpuPreferences();
    const index = visible.findIndex(item => item.gpu === gpu);
    if (index < 0) return;
    const neighbor = visible[index + (direction === "up" ? -1 : 1)];
    if (!neighbor) return;
    saveGpuPreferences(colabSnapshot.gpuPreferences.map(item => {
      if (item.gpu === gpu) return neighbor;
      return item.gpu === neighbor.gpu ? visible[index] : item;
    }));
  },
  async run(action: ColabOperation, mode: ComfyEnvironmentMode, idleMinutes?: ColabIdleMinutes) {
    reconcileColabAccount();
    const { status, operation, cancelling } = colabSnapshot;
    if (!status || !colabScope) return;
    const cleanup = action === "release" && status.managed;
    if (!colabCanStart(status) && !cleanup) return;
    if (status.error === "account_changed") return;
    if (action === "cancel") {
      if (cancelling || !["authorization", "start"].includes(operation ?? "")
          && !status.authorization_pending && !["provisioning", "bootstrapping"].includes(status.phase)) return;
    } else if (operation || cancelling) return;
    const selectedGpus = action === "start" ? selectedGpuOrder(visibleGpuPreferences()) : [];
    if (action === "start" && (status.managed || !status.tier || !selectedGpus.length)) return;
    const version = colabVersion;
    publishColab(action === "cancel" ? { cancelling: true, error: "" } : { operation: action, error: "" });
    try {
      switch (action) {
        case "authorization": await colabStartAuthorization(); break;
        case "start":
          await colabCreateRuntime({ mode: "priority", gpus: selectedGpus }, mode, () => {
            reconcileColabAccount();
            return version === colabVersion;
          });
          break;
        case "cancel": await colabCancel(); break;
        case "release": await colabReleaseRuntime(); break;
        case "unlink": await colabUnlink(); break;
        case "idle": if (idleMinutes !== undefined) await colabSetIdleMinutes(idleMinutes); break;
      }
    } catch (error) {
      if (version === colabVersion) publishColab({ error: colabErrorMessage(error, selectedGpus.join("、")) });
    } finally {
      if (version === colabVersion) {
        // Read back after the action even if an older poll has not returned yet.
        const activeRead = colabRead;
        await activeRead;
        if (version === colabVersion) await refreshColab();
        if (version === colabVersion) publishColab(action === "cancel" ? { cancelling: false } : { operation: undefined });
      }
    }
  },
};

const readColab = () => accountScope(useStore.getState()) === colabScope ? colabSnapshot : initialColab;
export function useColabEnvironment() {
  const snapshot = useSyncExternalStore(subscribeColab, readColab);
  const allowed = colabCanStart(snapshot.status);
  const visible = allowed || Boolean(snapshot.status?.managed);
  const gpuPreferences = visibleGpuPreferences(snapshot);
  return { ...snapshot, gpuPreferences, selectedGpus: selectedGpuOrder(gpuPreferences), allowed, visible, target: visible ? snapshot.target : "local" as const };
}
