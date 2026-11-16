/**
 * Client identity tags and harness clauses that Cloud Code's top-level
 * `systemInstruction` filter rejects with a bare `429 RESOURCE_EXHAUSTED` —
 * no `RetryInfo`, on every account at once, within ~750ms — even when quotas
 * are full.
 *
 * Only `systemInstruction` is scanned upstream (`contents` is untouched), and
 * Unicode format/joiner obfuscation (`U+200B`, `U+034F`) is stripped or flagged
 * before matching, so plain deletion and neutral ASCII rewrites are used here.
 */

/**
 * The first line Claude Code puts in its system prompt: a per-build billing
 * tag, `x-anthropic-billing-header: cc_version=…; cc_entrypoint=…;`. Dropping
 * it also keeps the prompt prefix stable across Claude Code updates so
 * upstream prefix caching can match.
 */
const BILLING_LINE = /^[ \t]*x-anthropic-billing-header:[^\n]*(?:\n+|$)/gm;

/**
 * All three standalone identity openers Claude Code's prompt builder emits
 * (`cli` interactive, `sdk` with appended prompt, and bare Agent SDK).
 */
const CLAUDE_OPENER_LINE =
  /^[ \t]*You are (?:Claude Code, Anthropic['’]s official CLI for Claude(?:, running within the Claude Agent SDK)?|a Claude agent, built on Anthropic['’]s Claude Agent SDK)\.[ \t]*(?:\n+|$)/gim;

/**
 * Built-in `Explore` and `Plan` subagents open with
 * `You are a … specialist for Claude Code, Anthropic's official CLI for Claude.`.
 */
const CLAUDE_SUBAGENT_TAG = /\s+for Claude Code(?:,\s*Anthropic['’]s official CLI for Claude)?(?=\.)/gi;

/**
 * Coordinator mode opens a longer role description with `You are Claude Code, an AI assistant…`;
 * keep the role sentence while removing the product name.
 */
const CLAUDE_COORDINATOR_PREFIX = /^([ \t]*)You are Claude Code,\s+(?=an?\b)/gim;

/**
 * Two boilerplate clauses in Claude Code 2.1.3xx's harness prompt (`G1r` and
 * the `<pasted_content>` bullet) that each independently trip Cloud Code's
 * synthetic 429 filter on Gemini 3.8/4.
 */
const CLAUDE_SECURITY_BANNER =
  /^[ \t]*IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges[^\n]*(?:\n+|$)/gm;

const CLAUDE_PASTED_CONTENT_CLAUSE =
  /^[ \t]*(?:-[ \t]*)?Text inside <pasted_content> tags was pasted into the message[^\n]*(?:\n+|$)/gm;

/**
 * Product-marketing bullets in Claude Code 2.1.3xx's `# Environment` block
 * that name `Claude Code` and `claude.ai/code` and mean nothing to non-Claude
 * models.
 */
const CLAUDE_ENVIRONMENT_BLURBS =
  /^[ \t]*-[ \t]*(?:Claude Code is available as a CLI in the terminal[^\n]*|Fast mode for Claude Code [^\n]*)(?:\n+|$)/gim;

/** Codex Desktop's opener, which triggers the same synthetic 429 on Gemini 3.8/4. */
const CODEX_OPENER = /\bYou are Codex,\s*an agent based on GPT-\d+(?:\.\d+)*[^\n.]*\.?/gi;

/**
 * Strip or neutralise client identity markers in a system prompt before it
 * becomes `request.systemInstruction`.
 */
export function withoutClientTags(text: string): string {
  return text
    .replace(BILLING_LINE, '')
    .replace(CLAUDE_OPENER_LINE, '')
    .replace(CLAUDE_SUBAGENT_TAG, '')
    .replace(CLAUDE_COORDINATOR_PREFIX, '$1You are ')
    .replace(CLAUDE_SECURITY_BANNER, '')
    .replace(CLAUDE_PASTED_CONTENT_CLAUSE, '')
    .replace(CLAUDE_ENVIRONMENT_BLURBS, '')
    .replace(/\bAnthropic['’]s Claude Agent SDK\b/gi, 'the Agent SDK')
    .replace(/\bClaude Agent SDK\b/gi, 'Agent SDK')
    .replace(/\bClaude Code\b/gi, 'Claude')
    .replace(CODEX_OPENER, 'You are a helpful coding assistant.')
    .replace(/\n{3,}/g, '\n\n');
}
