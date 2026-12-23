# Implementation Plan: Room recall namespace
### Task 1: Separate rooms retain their own namespaces on neural recall. Explicit entries retain their original namespaces. (SC-1, SC-2)
- Modify: src/agents/loader.ts and src/memory/custom-adapter.ts
- Test: __tests__/memory/custom-adapter.test.ts
- [x] 1.1 In __tests__/memory/custom-adapter.test.ts exercise two adapters with distinct room keys and a shared script. Assert the caller cannot relabel a neuron and entry arrays retain namespaces.
- [x] 1.2 Add required roomKey: string to CustomMemoryAdapterOptions in src/memory/custom-adapter.ts, save options.roomKey on the instance and set namespace: this.roomKey only in the neuron map. Pass roomKey: name in src/agents/loader.ts.
- [x] 1.3 Run bun test __tests__/memory/custom-adapter.test.ts and bun run build.
