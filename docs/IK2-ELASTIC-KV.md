# Inkling Mini elastic KV backing (Windows prototype)

`IK2_ELASTIC_KV=1` reserves the configured full-attention cache address space,
but physically backs only the portion required for the current request. It
does not change the model, FP8 format, context limit, or attention arithmetic.
Sliding-window rings, the drafter, and work buffers keep their existing layout.

The initial implementation supports Windows NVIDIA, one GPU, one conversation
slot, resident experts, and the Maya engine protocol. Unsupported layouts fail
at startup instead of quietly selecting a different memory policy. Host prompt
parking and KV streaming are excluded from this first implementation.

## Behaviour

- Reserve stable CUDA virtual addresses for the full configured context.
- Initially back 8,192 rows (rounded to physical allocation chunks).
- Before changing retained chat state, back the incoming prompt plus its full
  allowed answer and speculative verification margin. If this cannot fit, reject
  the request without throwing away the warm prefix or terminating the engine.
- Once the request finishes, synchronize and release only whole trailing chunks
  beyond the retained prefix/checkpoints plus an 8,192-token growth margin.
- Preserve both data and addresses for every retained row. No live KV is spilled
  to system RAM, and captured CUDA graphs retain their original pointers.
- Subtract future KV backing from expert and drafter budgets, so other engine
  allocations cannot consume the memory reserved for eventual context growth.

## Limits

This is allocation on demand, not a guarantee that a game can always take VRAM.
A long active conversation still needs its full retained KV prefix. A game can
also exhaust memory needed by a later request. Reducing the unused cache does
not reduce model weights, image encoder storage, or temporary work buffers.

The maximum KV-only saving is roughly 16 KiB per unbacked token with the current
Mini FP8 geometry, minus allocation rounding and the growth/answer margin.
At 200,704 configured positions and about 90,000 retained positions, this is
roughly 1.5 GiB, not an additional model-sized amount of free VRAM.

## Rollout and rollback

Build and test a separate candidate executable first. Enabling this requires
one engine restart; it cannot patch an already running CUDA allocator. Do not
advertise it as active based solely on changing the environment or writing a
config. Preserve the existing executable and config. Unset `IK2_ELASTIC_KV`
and load the original executable to return to eager cache allocation.

Qualification must cover VMM support, allocation/trim/regrow data preservation,
unchanged pointers, full-model generated-token parity, warm follow-up cache reuse,
compaction to a shorter prefix, cancellation, and recoverable growth failure.
Do not claim live rollout or unchanged model throughput before those checks.
