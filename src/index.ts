import type { Context } from "@deepseek-ai/cordis";

/**
 * DeepSeek Harness 副驾驶 — main entry of the Cordis bundle.
 *
 * This root entry intentionally stays a thin facade. Capabilities are mounted as independent plugin rows
 * by the bundle patch (dsh-copilot-memory, dsh-copilot-media); no media or memory implementation lives here.
 */
export function apply(_ctx: Context): void {
  // Nothing to register yet.
}