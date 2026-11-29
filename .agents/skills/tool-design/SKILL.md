---
name: tool-design
description: Design clear, unambiguous MCP tool contracts for AI agents (`waprib_*`): action-oriented naming, description-as-prompt, concise/json output formatting, recovery-oriented error messages, and read/write separation.
---

# Tool Design for `waprib` MCP Agents

Tools define the contract between deterministic TypeScript systems and LLM reasoning. The model never sees internal source code—only tool names, Zod/JSON schemas, annotations, and descriptions.

## Core Design Principles

1. **Tool Description as Prompt**
   Every tool description must clearly answer:
   - **What** the tool does
   - **When** to use it (and when to use a sibling tool instead, e.g., `waprib_resolve_contact` before `waprib_prepare_action`)
   - **What inputs** it accepts (with `.describe()` examples and defaults)
   - **What it returns** and what errors mean

2. **Consistent Namespacing & Separation of Concerns**
   - Prefix every MCP tool with `waprib_` using `snake_case` verb-noun names (`waprib_list_chats`, `waprib_read_messages`, `waprib_prepare_action`, `waprib_confirm_action`).
   - Keep read-only tools strictly separate from mutating/outbound tools (`readOnlyHint: true` vs `readOnlyHint: false` / `destructiveHint: true`).
   - Do not bloat the tool list with 30 overlapping mutators: consolidate mutating WhatsApp operations cleanly under discriminated `action_type` schemas on `waprib_prepare_action` + `waprib_confirm_action`, while keeping high-frequency read workflows distinct and ergonomic.

3. **Token-Efficient Response Formats**
   - Support `response_format: "markdown" | "json"` (default `"markdown"` for readable agent context, `"json"` for structured `structuredContent` consumption).
   - Always paginate list/search tools (`limit` default 20, max 100, `offset`, returning `total`, `count`, `has_more`, `next_offset`).
   - Never return raw binary blobs over 3 MB inline; use bounded `ImageContent` / `EmbeddedResource` (`<= 3 MB`) and disk-staged remote paths + SHA-256 + `scp` instructions above 3 MB.

4. **Actionable, Recovery-Friendly Errors**
   - Never return vague `"Invalid input"` or stack traces.
   - Return specific recovery guidance:
     - Ambiguous contact name -> list matching candidates with JIDs/saved names and ask caller/user to pick one.
     - Missing confirmation or expired draft -> state why and instruct to call `waprib_prepare_action` again.
     - Rate limit hit -> return retry-after milliseconds.
