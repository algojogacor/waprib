---
name: zod-validation-expert
description: "TypeScript-first runtime validation using Zod for .env configuration, runtime flags, and module boundary payloads."
---

# Zod Validation (Backend Config & Boundaries)

## Rules

- **Validate at Boundaries:** Parse `process.env` once at startup in `src/config.ts` with `z.object(...)` and infer `AppConfig` via `z.infer<typeof ConfigSchema>`. Fail fast on invalid configuration (e.g., `min > max` on throttle intervals).
- **Coercion for Env Strings:** Use explicit transforms/coercion (`z.coerce.number().int().positive()`, explicit `'true' | 'false'` boolean parsing — avoid `z.coerce.boolean()` because `"false"` is truthy in JS!).
- **Cross-Field Refinements:** Validate invariants with `.superRefine()` (e.g., `throttle.normal.minBatchSize <= throttle.normal.maxBatchSize`, `minFileDelayMs <= maxFileDelayMs`, `minBatchDelayMs <= maxBatchDelayMs`, and all delays strictly `> 0`).
- **Safe Parsing for Untrusted Metadata:** Use `safeParse` on external JSON payloads (`runtime_flags`, future MCP inputs) and surface clear validation messages.
