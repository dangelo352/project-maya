# DSH model switching

## Live progress and steering

The DSH bundle registers a session-scoped card above the composer. It follows DSH's durable `model/selection` event, shows the gate's real stages, and polls the selected backend's own status endpoint. The Qwen router reports `loading_model` and `active_model`; Maya reports loaded/unloaded state. Neither current endpoint exposes trustworthy byte- or percentage-level model-load progress, so the card uses an indeterminate animated bar until the backend confirms ready and never invents a percent.

When a switch is waiting on active local-model work, the card offers an explicit stop button. It targets only DSH session IDs currently holding the GPU gate, using DSH's normal session-cancel API. Queued inbox work remains in DSH. It does not cancel turns automatically.

## Switch latency and GPU memory

The next inference request starts the handoff by default. Merely selecting a model leaves the current GPU model and its prefix cache in place. The gate waits for active streams, unloads the old GPU model, and loads the requested model. Set `preloadOnSelection: true` only when model-picker preloading is preferred; that can displace a warm cache even if the selected model is never used. Host logs distinguish manual unload, inference handoff, and optional selection preload.

Normal Qwen unload parks the initialized vLLM engine and weights in system RAM. Full unload stops the engine. Maya currently exits its inference engine on unload and starts it again when selected. See [Warm unload](WARM-UNLOAD.md) for measurements and prompt cache behavior.

The current gate checks backend activity before unloading, including requests made directly to a model server. It verifies release before starting the selected model. If verification fails, DSH reports the error and releases the switch lock so a later request can retry.

## Explicit Qwen loading

`router-load.patch.py` adds an idempotent `POST /load` route to the local HyperQwen `model_router.py`. It serializes against inference and unload operations, uses the router's existing `ensure_model()` rollback path, and returns only when the engine is healthy. `/status` remains available during loading. Back up the live router file and restart its user service only when no Qwen turn is active:

```powershell
wsl -d Ubuntu -- cp -p /root/hyperqwen-task-native/single-user/model_router.py /root/hyperqwen-task-native/single-user/model_router.py.before-dsh-load-route
wsl -d Ubuntu -- python3 /mnt/e/Project-Maya/integrations/dsh-backend-gate/router-load.patch.py /root/hyperqwen-task-native/single-user/model_router.py
wsl -d Ubuntu -- systemctl --user restart hyperqwen-model-router.service
```

No `sudo` is needed. The DSH gate calls `POST /load` and waits for `/status` to show the selected model and a live engine PID.

To rebuild the browser module on another PC, install this package's development dependency and run its script from the plugin directory:

```powershell
pnpm install --dir E:\Project-Maya\integrations\dsh-backend-gate
pnpm --dir E:\Project-Maya\integrations\dsh-backend-gate bundle:client
```
