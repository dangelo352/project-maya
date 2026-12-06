window.__ModuleLoader__.load({
  id: "@maya/dsh-backend-gate",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// client-entry.js
var client_entry_exports = {};
__export(client_entry_exports, {
  apply: () => apply,
  default: () => client_entry_default,
  inject: () => inject,
  name: () => name
});
module.exports = __toCommonJS(client_entry_exports);
var import_react = __toESM(require("react"), 1);

// lib/strata-endpoints.js
var STRATA_ENDPOINTS = Object.freeze({
  "strata-qwen4": { port: 18044 },
  "strata-qwen4-fused": { port: 18049, direct: true, label: "Strata IQ4_XS" },
  "strata-qwen4-lysios": { port: 18050, requiresDirect: true, label: "Strata Lysios" },
  "strata-qwen4-dealign": { port: 18060, requiresDirect: true, label: "Strata Dealign" }
});
var STRATA_URLS = Object.freeze(Object.fromEntries(
  Object.entries(STRATA_ENDPOINTS).map(([name2, { port }]) => [name2, `http://127.0.0.1:${port}`])
));

// lib/local-backend-labels.js
var LOCAL_BACKEND_LABELS = Object.freeze({
  qwen: "Qwen",
  maya: "Maya",
  hyperinkling: "Hyperinkling",
  "jake-ai4": "Jake AI4",
  ...Object.fromEntries(Object.entries(STRATA_ENDPOINTS).map(([id, entry]) => [id, entry.label ?? "Strata"]))
});

// unload-client.js
var localModelRoute = "/api/dsh-local-model";
var pollIntervalMs = 4e3;
var noticeDurationMs = 15e3;
var unloadSlot = "conversation.input.model.options";
var warning = "Unload all local GPU models. Unloading clears the active prompt cache. Normal unload keeps Qwen weights in RAM for fast resume and prefetches Maya\u2019s weights into the Windows file cache when memory permits. Fully unload stops engines and background prefetch. Windows reclaims file cache as needed. New requests and goals may reload models.";
async function requestLocalModels(fetchImpl, { sessionId, signal, unload = false, mode = "normal", interrupt = false, csrfToken } = {}) {
  const freshToken = async () => {
    const snapshot = await requestLocalModels(fetchImpl, { signal });
    if (typeof snapshot.csrfToken !== "string" || !snapshot.csrfToken.trim()) {
      throw new Error("Local model endpoint did not provide a CSRF token. Refresh status and retry.");
    }
    return snapshot.csrfToken;
  };
  const options = { method: unload ? "POST" : "GET", credentials: "same-origin", cache: "no-store", signal };
  if (unload) {
    const token = typeof csrfToken === "string" && csrfToken.trim() ? csrfToken : await freshToken();
    options.headers = { "Content-Type": "application/json", "x-dsh-csrf-token": token };
    options.body = JSON.stringify({ backend: "all", mode, ...interrupt ? { interrupt: true } : {}, ...sessionId ? { sessionId } : {} });
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetchImpl(localModelRoute, options);
    let data;
    try {
      data = await response.json();
    } catch {
    }
    if (unload && attempt === 0 && response.status === 403 && data?.error === "csrf_token_required") {
      options.headers = { ...options.headers, "x-dsh-csrf-token": await freshToken() };
      continue;
    }
    if (!response.ok || data?.ok !== true) {
      const message = data?.message || data?.error || `Local model endpoint returned HTTP ${response.status}`;
      throw new Error(response.status === 409 ? `Local models are busy. ${message}` : message);
    }
    if (unload && !["unloaded", "already_idle"].includes(data.status)) {
      throw new Error("Local model endpoint did not confirm unload. Check status and retry.");
    }
    return data;
  }
}
function unloadView(snapshot, { inFlight = false, locked = false, notice = null, statusError = null, now = Date.now() } = {}) {
  const backends = (snapshot?.backends || []).filter((item) => Object.hasOwn(LOCAL_BACKEND_LABELS, item.backend));
  const hidden = backends.length === 0 || backends.every((item) => ["offline", "unloaded"].includes(item.state) && !item.checkpointCache);
  const unloading = Boolean(inFlight || ["interrupting", "unloading"].includes(snapshot?.unload?.phase));
  const busy = Boolean(locked || unloading || snapshot?.backendBusy || snapshot?.transitioning || snapshot?.activeRequests > 0 || snapshot?.pendingRequests > 0);
  const interrupt = busy && !unloading && snapshot?.supportsInterrupt === true;
  const recent = notice && now - notice.at < noticeDurationMs ? notice : null;
  const success = recent?.kind === "success" && backends.every((item) => (recent.mode === "full" ? ["offline", "unloaded", "sleeping"] : ["offline", "unloaded", "sleeping", "parked"]).includes(item.state));
  const error = recent?.kind === "error" ? recent.message : statusError || (snapshot?.unload?.phase === "error" ? snapshot.unload.error || "Unload failed. Retry when idle." : null);
  const states = backends.map((item) => {
    const name2 = LOCAL_BACKEND_LABELS[item.backend];
    const cache = { warming: "warming weight cache", prefetched: "weights prefetched" }[item.checkpointCache];
    const state = item.backend === "qwen" && item.state === "parked" ? "ready in RAM" : cache || item.state || "unknown";
    return `${name2}: ${state}`;
  }).join(" \xB7 ");
  return {
    visible: unloading || interrupt || !hidden || !!recent,
    disabled: busy && !interrupt || !!statusError || !snapshot || hidden && !interrupt,
    interrupt,
    busy,
    label: error ? `Unload unavailable: ${error}` : unloading ? "Unloading local models\u2026" : interrupt ? "This stops active local DSH work." : success && !backends.some((item) => item.state === "parked" || item.checkpointCache) ? recent.mode === "full" ? "Fully unloaded \xB7 model RAM released" : "Model unloaded \xB7 next request resumes or reloads" : states || "Local models unavailable",
    error: !!error,
    title: `${error ? `${error} ` : ""}${warning}${interrupt ? " This will stop active local DSH work." : ""}`
  };
}
function mountUnload(React2, slots, fetchImpl = fetch) {
  const h = React2.createElement;
  function UnloadControl({ sessionId, useSession, locked = false, reportFailure }) {
    const boundSessionId = useSession((value) => value.sessionId);
    const [snapshot, setSnapshot] = React2.useState(null);
    const [statusError, setStatusError] = React2.useState(null);
    const [notice, setNotice] = React2.useState(null);
    const [inFlight, setInFlight] = React2.useState(false);
    const request = React2.useRef(null);
    const mounted = React2.useRef(false);
    const refresh = React2.useRef(null);
    React2.useEffect(() => {
      mounted.current = true;
      let active = true;
      let timer, controller, timeout;
      const poll = async () => {
        clearTimeout(timer);
        controller?.abort();
        const current = new AbortController();
        controller = current;
        clearTimeout(timeout);
        timeout = setTimeout(() => current.abort(), 8e3);
        try {
          const data = await requestLocalModels(fetchImpl, { signal: current.signal });
          if (active && controller === current && !request.current) {
            setSnapshot(data);
            setStatusError(null);
          }
        } catch (error) {
          if (active && controller === current && !request.current) setStatusError(error?.message || "Status unavailable. Retry shortly.");
        } finally {
          if (controller === current) {
            clearTimeout(timeout);
            if (active) timer = setTimeout(poll, pollIntervalMs);
          }
        }
      };
      refresh.current = poll;
      void poll();
      return () => {
        active = false;
        mounted.current = false;
        refresh.current = null;
        clearTimeout(timer);
        clearTimeout(timeout);
        controller?.abort();
        request.current?.abort();
      };
    }, []);
    React2.useEffect(() => {
      if (!notice) return void 0;
      const timer = setTimeout(() => setNotice(null), Math.max(0, notice.at + noticeDurationMs - Date.now()));
      return () => clearTimeout(timer);
    }, [notice]);
    const view = unloadView(snapshot, { inFlight: !!inFlight, locked, notice, statusError });
    const unload = async (mode = "normal") => {
      if (request.current || view.disabled) return;
      const controller = new AbortController();
      request.current = controller;
      setInFlight(mode);
      try {
        await requestLocalModels(fetchImpl, { unload: true, mode, interrupt: view.interrupt, sessionId: sessionId || boundSessionId, signal: controller.signal, csrfToken: snapshot?.csrfToken });
        if (mounted.current) {
          setNotice({ kind: "success", mode, at: Date.now() });
          setStatusError(null);
        }
      } catch (error) {
        if (mounted.current) {
          const message = error?.message || "Unload failed. Retry when idle.";
          setNotice({ kind: "error", message, at: Date.now() });
          reportFailure?.(message);
        }
      } finally {
        if (request.current === controller) request.current = null;
        if (mounted.current) {
          setInFlight(false);
          void refresh.current?.();
        }
      }
    };
    if (!view.visible) return null;
    return h(
      "div",
      {
        "data-maya-model-unload": true,
        "aria-busy": view.busy,
        title: view.title,
        style: {
          display: "flex",
          flexDirection: "column",
          gap: 0,
          minWidth: 0,
          width: "100%",
          maxWidth: "100%",
          boxSizing: "border-box",
          fontFamily: "var(--dsw-font-family)",
          color: "var(--dsw-alias-label-secondary)",
          fontSize: 12,
          lineHeight: "18px"
        }
      },
      ...["normal", "full"].map((mode) => h("button", {
        key: mode,
        type: "button",
        role: "menuitem",
        disabled: view.disabled,
        onClick: () => unload(mode),
        "aria-label": view.interrupt ? mode === "full" ? "Stop local work and fully unload" : "Stop local work and unload model" : mode === "full" ? "Fully unload \u2014 all local GPU backends; release model RAM" : "Unload model \u2014 all local GPU backends; prepare for reload",
        "aria-busy": inFlight === mode,
        title: mode === "full" ? "Stop local engines and release model RAM. Next request cold loads the model." : view.title,
        style: {
          font: "inherit",
          fontSize: 13,
          lineHeight: "20px",
          textAlign: "left",
          color: view.disabled ? "var(--dsw-alias-label-dimmed)" : mode === "full" ? "var(--dsw-alias-label-secondary)" : "var(--dsw-alias-label-primary)",
          border: 0,
          borderRadius: "var(--dsw-radius-md)",
          padding: "7px 8px",
          minHeight: 34,
          width: "100%",
          maxWidth: "100%",
          cursor: view.disabled ? "default" : "pointer"
        }
      }, inFlight === mode ? "Unloading\u2026" : view.interrupt ? mode === "full" ? "Stop work & fully unload" : "Stop work & unload" : mode === "full" ? "Fully unload \xB7 release RAM" : "Unload model")),
      h("span", { role: "status", "aria-live": "polite", style: {
        minWidth: 0,
        padding: "0 8px 4px",
        overflowWrap: "anywhere",
        color: view.error ? "var(--dsw-alias-state-error-primary)" : "inherit"
      } }, view.label),
      h("style", null, "[data-maya-model-unload] button{background:transparent}[data-maya-model-unload] button:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}[data-maya-model-unload] button:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}")
    );
  }
  slots.inject(unloadSlot, () => slots.register({
    name: unloadSlot,
    id: "maya-model-unload",
    order: 100,
    label: "Unload local GPU models"
  }, UnloadControl));
}

// client-src.js
var POLL_MS = 1100;
var ROUTE = "/api/dsh-model-switch-status";
var backendLabels = {
  qwen: "HyperQwen",
  maya: "Maya",
  hyperinkling: "HyperInkling",
  "strata-qwen4": "Strata",
  "strata-qwen4-fused": "Strata Fused",
  "strata-qwen4-lysios": "Strata Lysios",
  "strata-qwen4-dealign": "Strata Dealign",
  "jake-ai4": "Jake AI4"
};
var modelLabels = {
  "qwen4-35b-a3b-openuncensored-q4-k-m": "Qwen 4 35B OpenUncensored Q4_K_M",
  "qwen4-35b-a3b-openuncensored-iq4-xs": "Qwen 4 35B OpenUncensored IQ4_XS",
  "qwen4-dealign-q4-k-m": "Dealign Q4_K_M"
};
function gpuModelView(snapshot) {
  if (snapshot === void 0) return { state: "checking", label: "Checking GPU model\u2026" };
  if (!snapshot?.backends?.length) return { state: "unavailable", label: "GPU model status unavailable" };
  const ready = snapshot.backends.filter((item) => item.state === "ready");
  const loading = snapshot.backends.filter((item) => ["loading", "reloading", "updating"].includes(item.state));
  const name2 = ({ backend, model }) => modelLabels[model] || model || backendLabels[backend] || backend;
  if (ready.length) {
    const names = ready.map(name2).join(" \xB7 ");
    const switching = loading.length ? ` \xB7 Loading ${loading.map(name2).join(" \xB7 ")}` : "";
    return {
      state: "ready",
      label: `On GPU \xB7 ${names}${switching}`,
      title: ready.map((item) => [name2(item), backendLabels[item.backend]].filter(Boolean).join(" \xB7 ")).join("\n")
    };
  }
  if (loading.length) return { state: "loading", label: `Loading on GPU \xB7 ${loading.map(name2).join(" \xB7 ")}` };
  if (snapshot.transitioning) return { state: "checking", label: "Switching GPU model\u2026" };
  if (snapshot.backends.some((item) => ["unknown", "error"].includes(item.state))) {
    return { state: "unavailable", label: "GPU model status unavailable" };
  }
  return { state: "idle", label: "No DSH model on GPU" };
}
var phaseLabels = {
  waiting: "Preparing model switch",
  "waiting-for-active-request": "Waiting for active DSH work",
  "checking-existing-models": "Checking GPU model state",
  "checking-selected-backend": "Checking selected model",
  unloading: "Releasing current model from GPU",
  loading: "Loading selected model",
  ready: "Model is ready",
  error: "Model switch failed",
  serving: "Model ready",
  "status-unavailable": "Waiting for backend status - no engine reading available"
};
function elapsedLabel(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1e3));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
function statusUrl(sessionId) {
  return `${ROUTE}?sessionId=${encodeURIComponent(sessionId)}`;
}
function showSessionStatus(snapshot, sessionId, running) {
  return snapshot?.sessionId === sessionId && (!snapshot.observed || running);
}
function observedSnapshot(data, sessionId, measured, now = Date.now()) {
  if (data?.sessionId === sessionId) return data;
  const state = data?.backendStatus?.state;
  const phase = state === "loading" ? "loading" : state === "ready" ? "serving" : !state && measured && measured.state !== "unavailable" ? "serving" : "status-unavailable";
  return {
    sessionId,
    backend: data?.backend || "local",
    model: data?.model || "Local inference engine",
    backendStatus: data?.backendStatus,
    phase,
    observed: true,
    startedAt: now,
    updatedAt: now
  };
}
function requestProgressLabel(snapshot) {
  if (!snapshot?.scopedStream || snapshot.statusUnavailable) return null;
  if (snapshot?.requestStage === "queued") return "Queued at model server";
  if (snapshot?.requestStage === "processing-prompt") return "Processing prompt \xB7 waiting for first token";
  if (snapshot?.requestStage === "awaiting-output") return "Waiting for first output";
  return null;
}
function prefillView(snapshot) {
  const activity = snapshot?.backendStatus?.activity;
  if (snapshot?.statusUnavailable || snapshot?.requestStage === "generating" || activity?.state !== "reading") return null;
  const processed = activity.prompt_read;
  const total = activity.prompt_total;
  const valid = Number.isFinite(processed) && Number.isFinite(total) && processed >= 0 && total > 0 && processed <= total;
  const rate = activity.prefill_tok_s_mean;
  const tokensPerSecond = Number.isFinite(rate) && rate > 0 ? rate : null;
  const eta = valid && tokensPerSecond !== null ? (total - processed) / tokensPerSecond : null;
  const etaSeconds = Number.isFinite(eta) ? Math.ceil(eta) : null;
  const compactCount = (value) => value >= 1e3 ? `${Math.round(value / 1e3)}K` : String(value);
  return {
    processed: valid ? processed : null,
    total: valid ? total : null,
    percent: valid ? processed / total * 100 : null,
    etaSeconds,
    tokensPerSecond,
    label: `Prefill ${valid ? `${compactCount(processed)} / ${compactCount(total)}` : "- progress unavailable"}${etaSeconds === null ? "" : ` - ETA ${elapsedLabel(etaSeconds * 1e3)}`}`,
    title: `${valid ? `Prefill ${processed} / ${total} tokens. ` : ""}Engine activity is shared across sessions.`
  };
}
function prefillStatusLabel(prefill, scoped) {
  const label = scoped ? prefill.label : `Shared ${prefill.label}`;
  if (prefill.tokensPerSecond === null) return label;
  return `${label} \xB7 ${Math.round(prefill.tokensPerSecond).toLocaleString("en-US")} tok/s`;
}
function isTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
function summaryTokenLabel(summary) {
  return isTokenCount(summary?.tokens) ? ` \xB7 ${summary.estimated ? "\u2248" : ""}${summary.tokens.toLocaleString("en-US")} tokens` : "";
}
function savedSummaryTokens(data) {
  if (isTokenCount(data.usage?.outputTokens)) return { summaryTokens: data.usage.outputTokens };
  if (!Array.isArray(data.summary)) return {};
  const characters = data.summary.reduce((total, block) => total + (block?.type === "text" && typeof block.text === "string" ? block.text.length : 0), 0);
  return characters ? { summaryTokens: Math.ceil(characters / 4), summaryTokensEstimated: true } : {};
}
function compactionProgress(phase, snapshot, rate, compaction) {
  if (phase === "compacted") {
    const compacted = isTokenCount(compaction?.shadowedTokens) ? ` \xB7 \u2248${compaction.shadowedTokens.toLocaleString("en-US")} tokens compacted` : "";
    const summary = isTokenCount(compaction?.summaryTokens) ? ` \xB7 ${compaction.summaryTokensEstimated ? "\u2248" : ""}${compaction.summaryTokens.toLocaleString("en-US")} summary tokens` : "";
    return { label: `Compaction finished${compacted}${summary}` };
  }
  if (phase === "saving-summary") {
    return { label: `Saving conversation summary${summaryTokenLabel({
      tokens: compaction?.summaryTokens,
      estimated: compaction?.summaryTokensEstimated
    })}` };
  }
  if (snapshot?.scopedStream && snapshot.statusUnavailable && isTokenCount(snapshot.summaryOutput?.tokens) && Number.isFinite(compaction?.startedAt) && snapshot.startedAt >= compaction.startedAt)
    return { label: `Compacting \xB7 last reported${summaryTokenLabel(snapshot.summaryOutput)}` };
  if (snapshot?.scopedStream && !snapshot.statusUnavailable && snapshot.scopedActivity !== true) {
    const tps2 = snapshot.summaryOutput?.estimatedTps;
    const speed = Number.isFinite(tps2) && tps2 > 0 ? ` \xB7 \u2248${Math.round(tps2)} TPS` : "";
    return { label: snapshot.requestStage === "generating" ? `Compacting \xB7 writing summary${summaryTokenLabel(snapshot.summaryOutput)}${speed}` : "Compacting \xB7 waiting for model" };
  }
  if (snapshot?.scopedActivity !== true || snapshot.statusUnavailable) {
    return { label: "Compacting \xB7 waiting for summary progress" };
  }
  const prefill = snapshot.requestStage === "generating" ? null : prefillView(snapshot);
  if (prefill) {
    const percent = prefill.percent === null ? "" : ` \xB7 ${prefill.percent.toFixed(1)}%`;
    const speed = prefill.tokensPerSecond === null ? "" : ` \xB7 ${Math.round(prefill.tokensPerSecond).toLocaleString("en-US")} tok/s prefill`;
    return { prefill, label: `Compacting${percent}${speed}` + prefill.label.replace(/^Prefill/, " \xB7 reading") };
  }
  if (snapshot.requestStage === "processing-prompt") return { label: "Compacting \xB7 reading conversation" };
  const activity = snapshot.backendStatus?.activity;
  const generating = activity?.state === "generating" || snapshot.requestStage === "generating";
  const tps = activity?.tok_s ?? (rate?.state === "live" && Number.isFinite(rate.tps) && rate.tps > 0 ? rate.tps : null);
  if (generating || !activity && !snapshot.requestStage && tps !== null) {
    const output = snapshot.summaryOutput?.estimated === false ? snapshot.summaryOutput : isTokenCount(activity?.generated) ? { tokens: activity.generated } : snapshot.summaryOutput;
    const count = summaryTokenLabel(output);
    return { label: `Compacting \xB7 writing summary${count}${tps === null ? "" : ` \xB7 ${tps.toFixed(1)} TPS`}` };
  }
  return { label: "Compacting \xB7 preparing summary" };
}
function compactionLifecycle(entries) {
  const open = /* @__PURE__ */ new Map();
  let finished = null;
  for (const entry of entries || []) {
    const event = entry.event || entry;
    if (event.type === "turn/start" || event.type === "turn/end" && event.data?.reason?.kind === "aborted") open.clear();
    const id = event.data?.compactionId;
    if (event.type === "compaction/start" && id) {
      open.set(id, { id, phase: "compacting", startedAt: event.time });
    } else if (event.type === "compaction/summary" && open.has(id)) {
      const { shadowedTokenCount } = event.data;
      open.set(id, {
        ...open.get(id),
        phase: "saving-summary",
        ...isTokenCount(shadowedTokenCount) && { shadowedTokens: shadowedTokenCount },
        ...savedSummaryTokens(event.data)
      });
    } else if (event.type === "compaction/end" && open.has(id)) {
      finished = { ...open.get(id), phase: event.data.error ? "compaction-error" : "compacted", finishedAt: event.time };
      open.delete(id);
    }
  }
  return [...open.values()].at(-1) || finished;
}
function mount(React2, slots, remoteSession, fetchImpl = fetch, sessions) {
  const h = React2.createElement;
  function GpuModelStatus() {
    const [snapshot, setSnapshot] = React2.useState(void 0);
    React2.useEffect(() => {
      let active = true;
      let timer;
      const controller = new AbortController();
      const poll = async () => {
        try {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5e3)]);
          const data = await requestLocalModels(fetchImpl, { signal });
          if (active) setSnapshot(data);
        } catch {
          if (active) setSnapshot(null);
        } finally {
          if (active) timer = setTimeout(poll, pollIntervalMs);
        }
      };
      void poll();
      return () => {
        active = false;
        clearTimeout(timer);
        controller.abort();
      };
    }, []);
    const { state, label, title } = gpuModelView(snapshot);
    return h(
      "div",
      {
        role: "status",
        "data-maya-gpu-model": state,
        title: title || label,
        style: {
          display: "flex",
          alignItems: "center",
          gap: 7,
          minHeight: 22,
          width: "100%",
          maxWidth: "var(--dsh-composer-card-max-width)",
          boxSizing: "border-box",
          padding: "0 12px",
          margin: "0 auto 3px",
          fontFamily: "var(--dsw-font-family)",
          color: "var(--dsw-alias-label-primary)",
          fontSize: 12,
          lineHeight: "20px"
        }
      },
      h("span", { "aria-hidden": true, style: {
        flex: "0 0 6px",
        height: 6,
        borderRadius: "50%",
        background: state === "ready" ? "var(--dsw-alias-state-business-primary, currentColor)" : "transparent",
        border: state === "ready" ? 0 : "1px solid currentColor",
        boxSizing: "border-box"
      } }),
      h("span", { style: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, label)
    );
  }
  function SwitchCard({ sessionId, useSession }) {
    const running = useSession((value) => value.running);
    const [compaction, setCompaction] = React2.useState(null);
    const [clock, setClock] = React2.useState(Date.now());
    const [rate, setRate] = React2.useState(null);
    const [snapshot, setSnapshot] = React2.useState(null);
    const [elapsed, setElapsed] = React2.useState(0);
    const [cancelState, setCancelState] = React2.useState("idle");
    React2.useEffect(() => {
      const source = sessions?.binding(sessionId)?.eventSource;
      if (!source) return void 0;
      const update = () => {
        const next = compactionLifecycle(source.getSnapshot().entries);
        setCompaction((previous) => previous?.id === next?.id && previous?.phase === next?.phase ? previous : next);
      };
      update();
      const unsubscribe = source.subscribe(update);
      const timer = setInterval(() => setClock(Date.now()), 1e3);
      return () => {
        unsubscribe();
        clearInterval(timer);
      };
    }, [sessionId]);
    React2.useEffect(() => {
      if (!sessionId) {
        setSnapshot(null);
        return void 0;
      }
      let active = true;
      let timer;
      let controller;
      let requestTimeout;
      const poll = async () => {
        controller = new AbortController();
        requestTimeout = setTimeout(() => controller?.abort(), 5e3);
        try {
          const response = await fetchImpl(statusUrl(sessionId), {
            cache: "no-store",
            signal: controller.signal
          });
          if (!response.ok) throw new Error(`status endpoint returned HTTP ${response.status}`);
          let data = await response.json();
          if (active && data?.sessionId === sessionId && data.scopedStream) setSnapshot(data);
          if (!data || data.sessionId !== sessionId) {
            try {
              const global = await fetchImpl(ROUTE, { cache: "no-store", signal: controller.signal });
              if (global.ok) data = await global.json() || data;
            } catch {
            }
          }
          let measured = null;
          try {
            const r = await fetchImpl("/api/dsh-server-tps", { cache: "no-store", signal: controller.signal });
            if (r.ok) measured = await r.json();
          } catch {
          }
          if (active) {
            setRate(measured);
            setSnapshot(observedSnapshot(data, sessionId, measured));
            if (!data || data.sessionId !== sessionId || ["ready", "error"].includes(data.phase)) {
              setCancelState("idle");
            }
          }
        } catch {
          if (active) setRate(null);
          if (active) setSnapshot((previous) => previous?.sessionId === sessionId ? { ...previous, statusUnavailable: true } : null);
        } finally {
          clearTimeout(requestTimeout);
          requestTimeout = void 0;
          controller = void 0;
          if (active) timer = setTimeout(poll, POLL_MS);
        }
      };
      void poll();
      return () => {
        active = false;
        clearTimeout(timer);
        clearTimeout(requestTimeout);
        controller?.abort();
      };
    }, [sessionId]);
    React2.useEffect(() => {
      if (!snapshot) return void 0;
      const tick = () => setElapsed(Math.max(0, Date.now() - snapshot.startedAt));
      tick();
      const timer = setInterval(tick, 1e3);
      return () => clearInterval(timer);
    }, [snapshot?.sessionId, snapshot?.startedAt]);
    React2.useEffect(() => {
      setCancelState("idle");
    }, [snapshot?.startedAt]);
    const compacting = compaction && ["compacting", "saving-summary"].includes(compaction.phase);
    const recentCompaction = compaction?.finishedAt && clock - compaction.finishedAt < 5e3;
    const progress = compacting || recentCompaction ? compactionProgress(compaction.phase, snapshot, rate, compaction) : null;
    const prefill = compacting ? progress.prefill : running && !recentCompaction && snapshot?.scopedActivity === true ? prefillView(snapshot) : null;
    const serving = snapshot?.phase === "serving" || snapshot?.phase === "ready";
    const requestLabel = running && serving ? requestProgressLabel(snapshot) : null;
    const switching = !serving && !snapshot?.observed && showSessionStatus(snapshot, sessionId, running);
    const visible = prefill || compacting || recentCompaction || requestLabel || switching;
    if (!visible) return null;
    const status = snapshot || {};
    const phase = compacting || recentCompaction ? compaction.phase : prefill ? "prefill" : status.phase;
    const done = phase === "ready" || phase === "compacted";
    const failed = phase === "error" || phase === "compaction-error";
    const waiting = phase === "waiting-for-active-request";
    const blockers = [...new Set(status.blockingSessionIds || [])];
    const modelName = status.model || status.backend || "Local model";
    const trackStyle = {
      height: 5,
      borderRadius: 99,
      overflow: "hidden",
      background: "var(--bg-soft, rgba(127,127,127,.2))",
      marginTop: 11
    };
    const fillStyle = {
      height: "100%",
      width: done ? "100%" : failed ? "100%" : "38%",
      borderRadius: 99,
      background: failed ? "var(--danger, #ef6262)" : "var(--dsw-alias-state-business-primary)",
      transformOrigin: "left center",
      animation: done || failed ? "none" : "maya-switch-travel 1.45s ease-in-out infinite",
      transition: "width .28s ease"
    };
    const stopAndSwitch = async () => {
      if (cancelState !== "idle" || blockers.length === 0) return;
      setCancelState("stopping");
      try {
        const results = await Promise.all(blockers.map((id) => remoteSession.cancel({ sessionId: id })));
        const failure = results.find((result) => result?.ok === false);
        setCancelState(failure ? `failed:${failure.error?.message || "DSH refused the stop request"}` : "sent");
      } catch (error) {
        setCancelState(`failed:${error?.message || "Could not contact DSH"}`);
      }
    };
    const textColor = failed ? "var(--danger, #ef6262)" : "var(--dsw-alias-label-primary)";
    const phaseLabel = compacting || phase === "compacted" ? progress.label : phase === "compaction-error" ? "Compaction failed" : prefill ? prefillStatusLabel(prefill, snapshot?.scopedActivity === true) : requestLabel || phaseLabels[phase] || "Waiting for backend status";
    const duration = compaction && (compacting || recentCompaction) ? (compaction.finishedAt || clock) - compaction.startedAt : done || failed ? Math.max(0, (status.finishedAt || Date.now()) - (status.startedAt || Date.now())) : elapsed;
    return h(
      "div",
      {
        "data-maya-model-switch": phase,
        role: "status",
        "aria-live": "polite",
        title: compacting ? phaseLabel : status.error || prefill?.title || `${phaseLabel}. Engine token readings are shared across sessions.`,
        style: {
          display: "flex",
          alignItems: "center",
          gap: 8,
          minHeight: 22,
          width: "100%",
          maxWidth: "var(--dsh-composer-card-max-width)",
          boxSizing: "border-box",
          padding: "0 12px",
          margin: "0 auto 3px",
          fontFamily: "var(--dsw-font-family)",
          color: failed ? "var(--dsw-alias-state-danger, #c33)" : "var(--dsw-alias-label-secondary)",
          fontSize: 12,
          lineHeight: "20px"
        }
      },
      h("style", null, "[data-chat-running]{display:none!important}@keyframes maya-switch-travel{0%{transform:translateX(-110%)}100%{transform:translateX(285%)}}@media(prefers-reduced-motion:reduce){[data-maya-model-switch] i{animation:none!important}}"),
      prefill?.percent != null ? h("span", {
        role: "progressbar",
        "aria-label": compacting ? "Compaction prefill" : "Prompt prefill",
        "aria-valuemin": 0,
        "aria-valuemax": prefill.total,
        "aria-valuenow": prefill.processed,
        "aria-valuetext": compacting ? phaseLabel : `${prefill.processed} / ${prefill.total} tokens`,
        style: { width: 42, height: 3, borderRadius: 4, overflow: "hidden", flex: "0 0 auto", background: "var(--dsw-alias-border-l2)" }
      }, h("i", { style: { display: "block", width: `${prefill.percent}%`, height: "100%", background: "var(--dsw-alias-state-business-primary)" } })) : (!prefill || compacting) && !done && !failed ? h("span", {
        role: "progressbar",
        "aria-label": phaseLabel,
        style: { width: 42, height: 3, borderRadius: 4, overflow: "hidden", flex: "0 0 auto", background: "var(--dsw-alias-border-l2)" }
      }, h("i", { style: { display: "block", width: "38%", height: "100%", background: "var(--dsw-alias-state-business-primary)", animation: "maya-switch-travel 1.45s ease-in-out infinite" } })) : null,
      h(
        "span",
        { style: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
        !compacting && status.error ? `Load failed: ${status.error}` : phaseLabel
      ),
      compacting || !status.observed ? h("span", { style: { marginLeft: "auto", flex: "0 0 auto", fontVariantNumeric: "tabular-nums" } }, elapsedLabel(compacting ? clock - compaction.startedAt : duration)) : null
    );
  }
  slots.inject("conversation.input.dock", () => {
    slots.register({
      name: "conversation.input.dock",
      id: "maya-gpu-model-status",
      order: -21,
      label: "GPU model status"
    }, GpuModelStatus);
    slots.register({
      name: "conversation.input.dock",
      id: "maya-model-switch-card",
      order: -20,
      label: "Live local-model switch status"
    }, SwitchCard);
  });
}

// client-entry.js
var name = "maya-model-switch-card";
var inject = [];
function apply(ctx) {
  ctx.inject(["slots", "sessions"], (clientCtx) => {
    const sessionActions = {
      cancel: ({ sessionId }) => {
        const session = clientCtx.sessions.binding(sessionId)?.session;
        if (!session) throw new Error("The selected DSH session is no longer available.");
        return session.cancel();
      }
    };
    mount(import_react.default, clientCtx.slots, sessionActions, fetch, clientCtx.sessions);
    mountUnload(import_react.default, clientCtx.slots, fetch);
  });
}
var client_entry_default = apply;

    return module.exports;
  },
});
