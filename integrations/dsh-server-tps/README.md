# DSH generated-token TPS pill

This DeepSeek Harness profile plugin reports output TPS from native local inference metrics. It does not infer token counts from stream chunks or count prompt-prefill tokens as output.

- Qwen/vLLM: `vllm:generation_tokens_total` from `127.0.0.1:18020/metrics`.
- Maya/Inkling: `live.tok_s` from `127.0.0.1:18022/metrics`, only while `live.state` is `generating`. This is Maya's native rolling decode window (currently five seconds). Reading, idle and unloaded report zero output TPS. Missing or invalid decode metrics report unavailable.
- HyperInkling: `vllm:generation_tokens_total` from `127.0.0.1:18023/metrics`.
- Strata: each gated server's rolling aggregate `live.tok_s`. During concurrent prefill, the sampler uses `hardware.tok_s` while any slot is decoding, with per-slot rates as a fallback for older engines.

For vLLM the plugin measures counter deltas over up to two seconds. Maya's Prometheus generated total updates on request completion: differencing that total caused false multi-thousand TPS bursts. The plugin now uses its live decode gauge instead. Multiple open DSH clients share a throttled sample. Rates are engine-wide, summed when multiple engines generate; they are not per-chat speeds. No prompt, output text, model name or session identifier is returned.

The composer pill displays `NN.N TPS` and shares one measurement across chats. Idle engines display `0.0 TPS`. If every metric endpoint is unavailable, the pill displays `TPS unavailable`.

Model changes on the same server need no TPS configuration. Adding a Strata endpoint to the gate's registry also adds it to TPS. For other local engines, add a loopback metrics endpoint to the plugin's profile. The default adapter accepts a native JSON `live.tok_s` gauge or the vLLM Prometheus output counter.

```yaml
- id: dsh-server-tps
  name: '@maya/dsh-server-tps'
  config:
    sources:
      - name: another-local-engine
        url: http://127.0.0.1:18052/metrics
```

## Install in the desktop profile

Keep the host and profile rows on the package root. DSH discovers the client bundle from that root entry. The package export selects the current sampler for it.

The desktop profile links this package from `E:\Project-Maya\integrations\dsh-server-tps` and already includes it in its bundle list. After changing the Host plugin, restart DeepSeek Harness so the updated server plugin loads. The client bundle is generated from `client-src.js`.

```powershell
cd E:/Project-Maya/integrations/dsh-server-tps
npm install
npm test
npm run bundle:client
```

The plugin exposes only the DSH authenticated Connection Fetch route `/api/dsh-server-tps`; it opens no listener of its own.
