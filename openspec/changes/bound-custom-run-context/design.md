## Context

The T01 fixture retained 16 tool exchanges. Reading a 48,000-byte file each turn increased serialized request size from 3,768 to 780,422 bytes while the message count went from 2 to 34. Cross-Run history is already assembled once and does not constrain this growth.

## Goals / Non-Goals

**Goals**

- Add a model-aware estimate immediately before each enabled Custom request.
- Keep valid assistant and tool sequences and retain information required to act on recent failures.
- Evaluate the same synthetic trajectory with the policy enabled and disabled.

**Non-Goals**

- Model-based summarization, new archive formats or tools, changes to SDK adapters, or a strict provider token or billing guarantee.

## Decisions

### Start with a reversible Custom configuration

Enable the policy with `AGENTHUB_CUSTOM_CONTEXT_BUDGET=on`. Leave it off by default so earlier evaluations remain comparable. Resolve the window from the existing model registry. Subtract the larger of the registry output reserve and an explicit positive completion limit, plus a 512-token margin. Keep evaluation-specific HTTP and byte gates in the existing request tracker.

### Estimate the projected request

Estimate text and JSON with the existing four-character heuristic, including system and Skill text, user input, history, tool schemas, assistant reasoning fields, and tool arguments and outcomes. Budget each visible image with a fixed 4,096-token heuristic in place of its URL or base64 data. Continue to send the original image data within the selected projection. Document the image proxy as an estimate rather than a provider-specific token count.

### Keep the initial prompt and complete exchanges

Keep the assembled system, supplied history (including pin and summary), and current user input as a protected prefix. Represent each tool turn by its assistant message plus the complete following tool responses and whether a tool failed. Resolve correlation within that turn so an ID reused on another turn does not join two groups. Preserve the newest complete exchange and the newest failure-bearing exchange when present. If the estimate is too high, discard the oldest other exchanges from active model context, retaining the surviving exchanges in order. SQLite and native event data remain the original evidence.

### Compact an individually recoverable success

If the retained exchanges are still over budget, allow the projection to replace the inline output of only successful, truncated native Bash results backed by complete, unexpired T03 archives. The compact tool message reports `contextCompacted: true`, preserves the observed success and output truncation fields, and carries the original `outputArchive` receipt and a hint to use the already available `read_bash_output` tool. It keeps the original message role, tool call ID and position. Failed results and successful results without complete, unexpired archives retain their full messages within retained exchanges.

Use the largest estimated savings first, with encounter order as the tie-breaker. Apply changes only once the projection fits. The original tool event and persisted evidence are published before the projection. References keep the T03 scope and lifetime. The budget switch and archive switch remain separate.

### Verify the two policies together

Use a scripted model response with two large successful synthetic logs and a short nonzero command in the same assistant tool exchange. Keep both T02 and T03 enabled for the before/after comparison. The original whole-exchange policy reaches its pre-transport budget rejection on that exchange. The new policy reaches the next request with the same calls and failure, and the script uses the compact receipts to search and range-read missing evidence from both archived logs. Assert the exact result, original execution evidence and measured request sizes. No model request goes to a provider.

### Stop before sending an oversized protected request

If the protected projection cannot fit, terminate the Run with `context_budget_exhausted`, preserving available usage and the original tool outcome. The rejection goes through the existing Runner failed path and occurs before the SDK transport or request-budget admission. The last completed assistant and tool observations stay available in persisted evidence. No extra model request is used to recover or summarize.

## Risks / Trade-offs

An omitted older exchange can contain an observation the model still needs. Keep this policy opt-in until an offline comparison establishes request-size behavior and a later controlled real-task comparison checks delivery correctness. Estimate accuracy varies with provider and content, particularly images and repetitive strings. Treat the measured HTTP bytes, estimated token ceiling, actual model accounting, and process memory as separate metrics.
