/**
 * The two editions of Reqwise Figma MCP, and what a free-edition caller is
 * told when it reaches for a Pro feature.
 *
 * This file ships in BOTH editions on purpose: the free edition must be able
 * to say "that is a Pro feature, here is where to get it" instead of a bare
 * "unknown tool", which reads as a bug. It names features, never how they work.
 */

export const PRO_URL = "https://ai4ba.com/figma-mcp";
export const FREE_REPO_URL = "https://github.com/hoangpm96/reqwise-figma-mcp";

/** "free" in the open-source export, "pro" here. The export rewrites this line. */
export const EDITION: "free" | "pro" = "free";

/** MCP tools that exist only in Pro. */
export const PRO_TOOLS = ["figma_design_system", "figma_record"] as const;

/** figma_diagram kinds that exist only in Pro. */
export const PRO_DIAGRAM_KINDS = ["journey", "persona", "usecase"] as const;

/** Plugin operations (figma_read ops and figma.* write methods) that exist only in Pro. */
export const PRO_OPERATIONS = [
  "list_demos",
  "get_demo_spec",
  "create_usecase",
  "create_journey",
  "create_persona",
  "generate_design_system",
  "build_demo",
  "delete_demo",
  "play_demo",
] as const;

/** figma.* sandbox methods that exist only in Pro (camelCase names agents call). */
export const PRO_METHODS = [
  "matchMainValues",
  "buildDemo",
  "playDemo",
  "deleteDemo",
  "listDemos",
  "getDemoSpec",
  "loadAvatar",
] as const;

export function isProFeature(name: string): boolean {
  return (
    (PRO_TOOLS as readonly string[]).includes(name) ||
    (PRO_DIAGRAM_KINDS as readonly string[]).includes(name) ||
    (PRO_OPERATIONS as readonly string[]).includes(name) ||
    (PRO_METHODS as readonly string[]).includes(name)
  );
}

/** The message a free-edition caller gets for a Pro feature. */
export function proFeatureMessage(name: string): { message: string; hint: string } {
  return {
    message: `"${name}" is a Reqwise Figma MCP Pro feature and is not included in the free edition.`,
    hint: `Tell the user it needs Pro: ${PRO_URL}. Everything in the free edition keeps working without it.`,
  };
}
