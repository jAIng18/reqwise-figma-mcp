/// <reference types="@figma/plugin-typings" />
/**
 * Quality audits beyond layout_audit:
 *
 *  - a11y_audit            contrast, touch-target size, controls with no name, tiny text
 *  - responsive_audit      resize a copy of a screen and report what breaks
 *  - audit_design_system   raw values where the file has a variable or style for them
 *  - apply_design_system   bind those raw values (exact matches only)
 *
 * All four report findings as data ({ rule, id, name, message, ... }) so an
 * agent can act on each one, and all four are bounded: a walk stops at
 * `maxNodes` and says so instead of timing out on a huge page.
 */
import { ErrorCode } from "../../shared/protocol.js";
import { HandlerContext, requireNode } from "../context.js";
import { compositeOver, contrastRatio, rgbToHex, type RGB } from "../color-util.js";
import { err } from "../errors.js";
import { r2 } from "../num.js";
import { effectiveBackground, firstSolidFillRgba, wcagMinRatio } from "./audit.js";

const DEFAULT_MAX_NODES = 5000;
const DEFAULT_MAX_FINDINGS = 200;

// ---------------------------------------------------------------------------
// Walking
// ---------------------------------------------------------------------------

interface WalkOptions {
  maxNodes: number;
  /** Do not descend into instances (their content belongs to the component). */
  skipInstanceContent?: boolean;
}

interface WalkResult {
  nodes: SceneNode[];
  truncated: boolean;
  skippedInstances: number;
}

/** Visible nodes of a subtree, depth-first in document order, bounded. */
function walk(root: BaseNode, opts: WalkOptions): WalkResult {
  const nodes: SceneNode[] = [];
  let truncated = false;
  let skippedInstances = 0;
  const visit = (node: BaseNode, isRoot: boolean): void => {
    if (truncated) return;
    if (node.type !== "PAGE" && node.type !== "DOCUMENT") {
      const scene = node as SceneNode;
      if (scene.visible === false) return;
      if (nodes.length >= opts.maxNodes) {
        truncated = true;
        return;
      }
      nodes.push(scene);
      if (opts.skipInstanceContent && scene.type === "INSTANCE" && !isRoot) {
        skippedInstances++;
        return;
      }
    }
    if ("children" in node) {
      for (const child of (node as ChildrenMixin).children) visit(child, false);
    }
  };
  visit(root, true);
  return { nodes, truncated, skippedInstances };
}

async function auditRoot(p: Record<string, unknown>): Promise<BaseNode> {
  if (typeof p.nodeId === "string" && p.nodeId.length > 0) return requireNode(p.nodeId);
  return figma.currentPage.selection[0] ?? figma.currentPage;
}

function boundedInt(v: unknown, fallback: number, max: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), max) : fallback;
}

interface Finding {
  rule: string;
  severity: "error" | "warning";
  id: string;
  name: string;
  message: string;
  [extra: string]: unknown;
}

function countByRule(findings: Finding[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of findings) out[f.rule] = (out[f.rule] ?? 0) + 1;
  return out;
}

// ---------------------------------------------------------------------------
// a11y_audit
// ---------------------------------------------------------------------------

const CONTROL_NAME =
  /(^|[\s/_.-])(button|btn|link|tab|toggle|switch|checkbox|radio|chip|input|field|textfield|select|dropdown|menu ?item|icon ?button|fab|stepper|slider)([\s/_.-]|$)/i;
/** Layer names Figma hands out by default — they say nothing about purpose. */
const DEFAULT_NAME =
  /^(frame|group|rectangle|ellipse|vector|line|polygon|star|instance|component|union|subtract|image|slice)( \d+)?$/i;

function hasReactions(node: SceneNode): boolean {
  const reactions = (node as { reactions?: readonly unknown[] }).reactions;
  return Array.isArray(reactions) && reactions.length > 0;
}

/** Something a user is expected to press or type into. */
export function isControl(node: SceneNode): boolean {
  if (node.type === "TEXT") return hasReactions(node);
  if (hasReactions(node)) return true;
  const container = node.type === "FRAME" || node.type === "INSTANCE" || node.type === "COMPONENT";
  return container && CONTROL_NAME.test(node.name);
}

function hasTextInside(node: SceneNode): boolean {
  if (node.type === "TEXT") return (node as TextNode).characters.trim().length > 0;
  if (!("children" in node)) return false;
  return (node as ChildrenMixin).children.some((c) => c.visible !== false && hasTextInside(c));
}

/** Opacity of the node and every ancestor, multiplied. */
function inheritedOpacity(node: SceneNode): number {
  let o = 1;
  for (let cur: BaseNode | null = node; cur; cur = cur.parent) {
    const v = (cur as { opacity?: unknown }).opacity;
    if (typeof v === "number") o *= v;
  }
  return o;
}

/** a11y_audit: contrast, touch targets, unnamed controls, tiny text. */
export async function a11yAudit(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const root = await auditRoot(p);
  const level = String(p.level ?? "AA").toUpperCase() === "AAA" ? "AAA" : "AA";
  const minTarget = typeof p.minTouchTarget === "number" && p.minTouchTarget > 0 ? p.minTouchTarget : 44;
  const minFont = typeof p.minFontSize === "number" && p.minFontSize > 0 ? p.minFontSize : 12;
  const maxFindings = boundedInt(p.maxFindings, DEFAULT_MAX_FINDINGS, 2000);
  const { nodes, truncated } = walk(root, { maxNodes: boundedInt(p.maxNodes, DEFAULT_MAX_NODES, 50_000) });

  const findings: Finding[] = [];
  let texts = 0;
  let controls = 0;
  let unmeasuredText = 0;
  // A control nested in a control (the label frame inside a button) is the same target.
  const reportedControls = new Set<string>();
  const insideReported = (node: SceneNode): boolean => {
    for (let cur = node.parent; cur; cur = cur.parent) if (reportedControls.has(cur.id)) return true;
    return false;
  };

  for (const node of nodes) {
    if (node.type === "TEXT") {
      const text = node as TextNode;
      if (text.characters.trim().length === 0) continue;
      texts++;
      const size = typeof text.fontSize === "number" ? text.fontSize : null;
      if (size !== null && size < minFont) {
        findings.push({
          rule: "small-text",
          severity: "warning",
          id: text.id,
          name: text.name,
          message: `Text is ${r2(size)}px; below ${minFont}px it is hard to read.`,
          fontSize: r2(size),
        });
      }
      const fg = firstSolidFillRgba(text);
      const bg = effectiveBackground(text);
      if (!fg || !bg) {
        // Gradient/image text or no solid surface behind it: not measurable here.
        unmeasuredText++;
      } else {
        const color: RGB = compositeOver({ ...fg, a: fg.a * inheritedOpacity(text) }, bg);
        const ratio = contrastRatio(color, bg);
        const aa = wcagMinRatio(text);
        const need = level === "AAA" ? (aa === 3 ? 4.5 : 7) : aa;
        if (ratio < need) {
          findings.push({
            rule: "contrast",
            severity: "error",
            id: text.id,
            name: text.name,
            message: `Contrast ${r2(ratio)}:1 is below the ${need}:1 that WCAG ${level} asks for this text.`,
            ratio: r2(ratio),
            required: need,
            color: rgbToHex(color),
            background: rgbToHex(bg),
          });
        }
      }
    }

    if (isControl(node)) {
      controls++;
      if (insideReported(node)) continue;
      reportedControls.add(node.id);
      const w = (node as LayoutMixin).width;
      const h = (node as LayoutMixin).height;
      if (typeof w === "number" && typeof h === "number" && (w < minTarget || h < minTarget)) {
        findings.push({
          rule: "touch-target",
          severity: "warning",
          id: node.id,
          name: node.name,
          message: `Target is ${r2(w)}×${r2(h)}px; at least ${minTarget}×${minTarget}px is needed to hit it reliably.`,
          width: r2(w),
          height: r2(h),
          required: minTarget,
        });
      }
      if (!hasTextInside(node) && DEFAULT_NAME.test(node.name.trim())) {
        findings.push({
          rule: "unnamed-control",
          severity: "error",
          id: node.id,
          name: node.name,
          message: `This control has no text and its layer is still called "${node.name}" — nothing says what it does.`,
          hint: "Rename the layer to what the control does (it becomes the accessible name in handoff), or give it a visible label.",
        });
      }
    }
  }

  const shown = findings.slice(0, maxFindings);
  return {
    nodeId: root.id,
    level,
    passed: findings.filter((f) => f.severity === "error").length === 0,
    summary: {
      nodesChecked: nodes.length,
      textNodes: texts,
      controls,
      findings: findings.length,
      byRule: countByRule(findings),
      ...(unmeasuredText > 0 ? { textNotMeasured: unmeasuredText } : {}),
    },
    findings: shown,
    ...(findings.length > shown.length ? { omittedFindings: findings.length - shown.length } : {}),
    ...(truncated ? { truncated: true, hint: "The walk stopped at maxNodes; audit one screen at a time or raise maxNodes." } : {}),
  };
}

// ---------------------------------------------------------------------------
// responsive_audit
// ---------------------------------------------------------------------------

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

function boxOf(node: SceneNode): Box | null {
  const b = (node as { absoluteBoundingBox?: Box | null }).absoluteBoundingBox;
  return b ?? null;
}

function hasAutoLayout(node: SceneNode): boolean {
  return "layoutMode" in node && (node as FrameNode).layoutMode !== "NONE";
}

/** Original and copy share a structure; pair them up in document order. */
function pairUp(a: SceneNode, b: SceneNode, out: Array<[SceneNode, SceneNode]>): void {
  out.push([a, b]);
  if (!("children" in a) || !("children" in b)) return;
  const ka = (a as ChildrenMixin).children;
  const kb = (b as ChildrenMixin).children;
  for (let i = 0; i < Math.min(ka.length, kb.length); i++) pairUp(ka[i]!, kb[i]!, out);
}

function auditAtWidth(original: SceneNode & LayoutMixin, copy: SceneNode & LayoutMixin, width: number): Finding[] {
  const findings: Finding[] = [];
  const rootBox = boxOf(copy);
  const originalWidth = original.width;
  const pairs: Array<[SceneNode, SceneNode]> = [];
  pairUp(original, copy, pairs);

  const overflowing = new Set<string>();
  for (const [orig, now] of pairs) {
    if (now === copy || now.visible === false) continue;
    const box = boxOf(now);

    // 1. Sticks out of the screen sideways. Report the outermost offender only.
    if (rootBox && box) {
      const right = box.x + box.width - (rootBox.x + rootBox.width);
      const left = rootBox.x - box.x;
      const over = Math.max(right, left);
      const parentOver = now.parent ? overflowing.has(now.parent.id) : false;
      if (over > 0.5) {
        overflowing.add(now.id);
        if (!parentOver) {
          findings.push({
            rule: "overflow",
            severity: "error",
            id: orig.id,
            name: orig.name,
            message: `At ${width}px this layer sticks out of the screen by ${r2(over)}px.`,
            overflowBy: r2(over),
            layerWidth: r2(box.width),
          });
        }
        continue;
      }
    }

    // 2. Was full-width, did not follow the screen when it grew.
    const ow = (orig as LayoutMixin).width;
    const nw = (now as LayoutMixin).width;
    const parent = orig.parent as (SceneNode & LayoutMixin) | null;
    if (
      width > originalWidth &&
      typeof ow === "number" &&
      typeof nw === "number" &&
      parent &&
      typeof parent.width === "number" &&
      ow >= parent.width * 0.9 &&
      ow >= originalWidth * 0.5 &&
      Math.abs(nw - ow) < 0.5
    ) {
      // Its parent did not stretch either → the parent is the finding.
      const parentNow = now.parent as (SceneNode & LayoutMixin) | null;
      const parentStuck = parent !== original && parentNow && Math.abs(parentNow.width - parent.width) < 0.5;
      if (!parentStuck) {
        findings.push({
          rule: "does-not-stretch",
          severity: "warning",
          id: orig.id,
          name: orig.name,
          message: `Spans the screen at ${r2(originalWidth)}px but stays ${r2(ow)}px wide at ${width}px, leaving a gap.`,
          hint: hasAutoLayout(parent)
            ? 'Set layoutSizingHorizontal: "FILL" (layoutAlign STRETCH) on it.'
            : 'Its parent has no auto layout — set constraints.horizontal to "STRETCH", or give the parent auto layout.',
        });
      }
    }
  }
  return findings;
}

/**
 * responsive_audit: resize a COPY of a screen to each width and report what
 * breaks. The copies are removed again unless keep:true, in which case they
 * are left beside the original for a look.
 */
export async function responsiveAudit(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const node = await requireNode(p.nodeId);
  if (!("resize" in node) || !("clone" in node) || !("children" in node)) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      `responsive_audit needs a screen frame; "${node.id}" is a ${node.type}.`,
      "Pass the id of a top-level FRAME (or COMPONENT) that holds the screen.",
    );
  }
  const screen = node as FrameNode;
  const raw = Array.isArray(p.widths) ? p.widths : p.width !== undefined ? [p.width] : [375, 768, 1280];
  const widths = [...new Set(raw.filter((w): w is number => typeof w === "number" && w >= 1 && w <= 10_000))].slice(0, 8);
  if (widths.length === 0) {
    throw err(ErrorCode.INVALID_PARAMS, "responsive_audit needs widths as positive numbers.", "Example: widths: [375, 768, 1280].");
  }
  const keep = p.keep === true;

  const notes: string[] = [];
  if (!hasAutoLayout(screen)) {
    notes.push(
      "The screen has no auto layout: its children are positioned absolutely and only follow a resize through their constraints.",
    );
  }

  const results: Array<Record<string, unknown>> = [];
  let offset = 0;
  for (let i = 0; i < widths.length; i++) {
    const width = widths[i]!;
    ctx.progress(i, widths.length, `${width}px`);
    const copy = screen.clone();
    try {
      // Off to the side, so a kept copy never covers existing work.
      offset += (i === 0 ? screen.width : widths[i - 1]!) + 80;
      copy.x = screen.x + offset;
      copy.y = screen.y;
      copy.name = `${screen.name} @ ${width}`;
      copy.resize(width, copy.height);
      const findings = auditAtWidth(screen, copy, width);
      results.push({
        width,
        height: r2(copy.height),
        passed: findings.filter((f) => f.severity === "error").length === 0,
        byRule: countByRule(findings),
        findings: findings.slice(0, DEFAULT_MAX_FINDINGS),
        ...(keep ? { copyId: copy.id } : {}),
      });
    } finally {
      if (!keep) copy.remove();
    }
  }
  return {
    nodeId: screen.id,
    originalWidth: r2(screen.width),
    passed: results.every((r) => r.passed === true),
    results,
    ...(notes.length > 0 ? { notes } : {}),
    ...(keep ? { hint: "The resized copies were kept beside the original; delete them when done." } : {}),
  };
}

// ---------------------------------------------------------------------------
// Design-system compliance
// ---------------------------------------------------------------------------

type NumericField =
  | "topLeftRadius"
  | "topRightRadius"
  | "bottomLeftRadius"
  | "bottomRightRadius"
  | "itemSpacing"
  | "counterAxisSpacing"
  | "paddingLeft"
  | "paddingRight"
  | "paddingTop"
  | "paddingBottom";

const RADIUS_FIELDS: NumericField[] = ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"];
const SPACING_FIELDS: NumericField[] = [
  "itemSpacing",
  "counterAxisSpacing",
  "paddingLeft",
  "paddingRight",
  "paddingTop",
  "paddingBottom",
];

interface ColorVar {
  variable: Variable;
  hex: string;
}
interface NumberVar {
  variable: Variable;
  value: number;
}

interface DesignSystemIndex {
  colors: ColorVar[];
  numbers: NumberVar[];
  textStyles: TextStyle[];
}

/** A variable's value in its collection's default mode, following aliases. */
async function resolvedValue(variable: Variable, depth = 0): Promise<unknown> {
  if (depth > 6) return undefined;
  const collection = await figma.variables.getVariableCollectionByIdAsync(variable.variableCollectionId);
  const modeId = collection?.defaultModeId ?? Object.keys(variable.valuesByMode)[0];
  const value = modeId ? variable.valuesByMode[modeId] : undefined;
  if (value && typeof value === "object" && (value as { type?: string }).type === "VARIABLE_ALIAS") {
    const target = await figma.variables.getVariableByIdAsync((value as VariableAlias).id);
    return target ? resolvedValue(target, depth + 1) : undefined;
  }
  return value;
}

async function buildIndex(): Promise<DesignSystemIndex> {
  const index: DesignSystemIndex = { colors: [], numbers: [], textStyles: [] };
  const variables = await figma.variables.getLocalVariablesAsync();
  for (const variable of variables) {
    if (variable.resolvedType !== "COLOR" && variable.resolvedType !== "FLOAT") continue;
    const value = await resolvedValue(variable);
    if (variable.resolvedType === "COLOR" && value && typeof value === "object" && "r" in value) {
      const c = value as RGBA;
      // A translucent token is not "the same colour" as an opaque raw value.
      if (c.a === undefined || c.a >= 0.999) index.colors.push({ variable, hex: rgbToHex(c) });
    } else if (variable.resolvedType === "FLOAT" && typeof value === "number") {
      index.numbers.push({ variable, value });
    }
  }
  index.textStyles = await figma.getLocalTextStylesAsync();
  return index;
}

type ColorUse = "fills" | "strokes";

function colorScopesFor(node: SceneNode, use: ColorUse): VariableScope[] {
  if (use === "strokes") return ["ALL_SCOPES", "STROKE_COLOR"];
  if (node.type === "TEXT") return ["ALL_SCOPES", "ALL_FILLS", "TEXT_FILL"];
  if (node.type === "FRAME" || node.type === "COMPONENT" || node.type === "COMPONENT_SET" || node.type === "INSTANCE") {
    return ["ALL_SCOPES", "ALL_FILLS", "FRAME_FILL"];
  }
  return ["ALL_SCOPES", "ALL_FILLS", "SHAPE_FILL"];
}

function inScope(variable: Variable, wanted: VariableScope[]): boolean {
  const scopes = variable.scopes ?? [];
  // No scopes recorded (older files, mocks) means "anywhere".
  return scopes.length === 0 || scopes.some((s) => wanted.includes(s));
}

function isBoundPaint(paint: Paint): boolean {
  return !!(paint as SolidPaint).boundVariables?.color;
}

function hasStyle(node: SceneNode, key: "fillStyleId" | "strokeStyleId" | "textStyleId" | "effectStyleId"): boolean {
  const v = (node as unknown as Record<string, unknown>)[key];
  return (typeof v === "string" && v.length > 0) || typeof v === "symbol";
}

function sameLineHeight(a: LineHeight, b: LineHeight): boolean {
  if (a.unit !== b.unit) return false;
  return a.unit === "AUTO" || Math.abs((a as { value: number }).value - (b as { value: number }).value) < 0.01;
}

function matchingTextStyles(text: TextNode, styles: TextStyle[]): TextStyle[] {
  const font = text.fontName;
  const size = text.fontSize;
  const lh = text.lineHeight;
  if (typeof font !== "object" || typeof size !== "number" || typeof lh !== "object") return [];
  return styles.filter(
    (s) =>
      s.fontName.family === (font as FontName).family &&
      s.fontName.style === (font as FontName).style &&
      Math.abs(s.fontSize - size) < 0.01 &&
      sameLineHeight(s.lineHeight, lh as LineHeight),
  );
}

/** One raw value the design system has (or lacks) an answer for. */
interface Deviation {
  node: SceneNode;
  rule: "raw-color" | "raw-number" | "text-without-style";
  field: string;
  /** Paint index for raw-color. */
  index?: number;
  value: string | number;
  /** Exact matches, best first. Empty = the system has nothing for this value. */
  candidates: Array<Variable | TextStyle>;
}

function isMixed(v: unknown): boolean {
  return typeof v === "symbol";
}

function boundNumber(node: SceneNode, field: string): boolean {
  const bound = (node as { boundVariables?: Record<string, unknown> }).boundVariables;
  return !!bound && bound[field] !== undefined;
}

function scanNode(node: SceneNode, index: DesignSystemIndex, out: Deviation[]): void {
  for (const use of ["fills", "strokes"] as const) {
    if (!(use in node)) continue;
    if (hasStyle(node, use === "fills" ? "fillStyleId" : "strokeStyleId")) continue;
    const paints = (node as unknown as Record<string, unknown>)[use];
    if (!Array.isArray(paints)) continue;
    (paints as Paint[]).forEach((paint, i) => {
      if (paint.type !== "SOLID" || paint.visible === false || isBoundPaint(paint)) return;
      const hex = rgbToHex(paint.color);
      const wanted = colorScopesFor(node, use);
      const candidates = index.colors.filter((c) => c.hex === hex && inScope(c.variable, wanted)).map((c) => c.variable);
      out.push({ node, rule: "raw-color", field: use, index: i, value: hex, candidates });
    });
  }

  if (node.type === "TEXT") {
    if (!hasStyle(node, "textStyleId") && (node as TextNode).characters.length > 0) {
      const text = node as TextNode;
      const size = text.fontSize;
      out.push({
        node,
        rule: "text-without-style",
        field: "textStyleId",
        value: typeof size === "number" && typeof text.fontName === "object" ? `${(text.fontName as FontName).family} ${(text.fontName as FontName).style} ${r2(size)}` : "mixed",
        candidates: matchingTextStyles(text, index.textStyles),
      });
    }
    return;
  }

  const numeric = (fields: NumericField[], scopes: VariableScope[]): void => {
    for (const field of fields) {
      if (!(field in node)) continue;
      const value = (node as unknown as Record<string, unknown>)[field];
      if (typeof value !== "number" || isMixed(value) || value === 0 || boundNumber(node, field)) continue;
      const candidates = index.numbers
        .filter((n) => Math.abs(n.value - value) < 0.001 && inScope(n.variable, scopes))
        .map((n) => n.variable);
      out.push({ node, rule: "raw-number", field, value, candidates });
    }
  };
  if ("cornerRadius" in node) numeric(RADIUS_FIELDS, ["ALL_SCOPES", "CORNER_RADIUS"]);
  if (hasAutoLayout(node)) numeric(SPACING_FIELDS, ["ALL_SCOPES", "GAP"]);
}

/** A scoped token beats an "anywhere" token; then the shorter name. */
function rankCandidates(candidates: Array<Variable | TextStyle>): Array<Variable | TextStyle> {
  const score = (c: Variable | TextStyle): number => {
    const scopes = (c as Variable).scopes;
    return Array.isArray(scopes) && scopes.length > 0 && !scopes.includes("ALL_SCOPES") ? 0 : 1;
  };
  return [...candidates].sort((a, b) => score(a) - score(b) || a.name.length - b.name.length || a.name.localeCompare(b.name));
}

async function scan(p: Record<string, unknown>): Promise<{
  root: BaseNode;
  deviations: Deviation[];
  walked: WalkResult;
  index: DesignSystemIndex;
}> {
  const root = await auditRoot(p);
  const index = await buildIndex();
  const walked = walk(root, {
    maxNodes: boundedInt(p.maxNodes, DEFAULT_MAX_NODES, 50_000),
    skipInstanceContent: true,
  });
  const deviations: Deviation[] = [];
  for (const node of walked.nodes) {
    // An instance's own paints come from its component; fix them there.
    if (node.type === "INSTANCE" && node !== root) continue;
    scanNode(node, index, deviations);
  }
  for (const d of deviations) d.candidates = rankCandidates(d.candidates);
  return { root, deviations, walked, index };
}

function emptySystemHint(index: DesignSystemIndex): string | undefined {
  if (index.colors.length + index.numbers.length + index.textStyles.length > 0) return undefined;
  return "This file has no local variables or text styles, so there is nothing to comply with. Create them first (setupTokens, setupTextStyles).";
}

/**
 * audit_design_system: where does this subtree use a raw value?
 *
 * Each finding says whether the file already has an exact token/style for the
 * value (`fixable: true` — apply_design_system will bind it) or not (the value
 * is off-system: change it to a token's value, or add a token for it).
 */
export async function auditDesignSystem(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const { root, deviations, walked, index } = await scan(p);
  const maxFindings = boundedInt(p.maxFindings, DEFAULT_MAX_FINDINGS, 2000);
  const onlyFixable = p.onlyFixable === true;

  const findings: Finding[] = [];
  for (const d of deviations) {
    const fixable = d.candidates.length > 0;
    if (onlyFixable && !fixable) continue;
    const what = d.rule === "raw-color" ? `${d.field === "fills" ? "Fill" : "Stroke"} ${d.value}` : d.rule === "raw-number" ? `${d.field} ${d.value}` : `Text (${d.value})`;
    findings.push({
      rule: d.rule,
      severity: "warning",
      id: d.node.id,
      name: d.node.name,
      field: d.field,
      value: d.value,
      fixable,
      message: fixable
        ? `${what} is a raw value; "${d.candidates[0]!.name}" has exactly this value.`
        : d.rule === "text-without-style"
          ? `${what} uses no text style, and no local text style matches it.`
          : `${what} is a raw value with no matching ${d.rule === "raw-color" ? "color" : "number"} variable.`,
      ...(fixable ? { suggestion: d.candidates[0]!.name } : {}),
      ...(d.candidates.length > 1 ? { alternatives: d.candidates.slice(1, 6).map((c) => c.name) } : {}),
    });
  }

  const nodesWithFindings = new Set(deviations.map((d) => d.node.id)).size;
  const checked = walked.nodes.length;
  const shown = findings.slice(0, maxFindings);
  const hint = emptySystemHint(index);
  return {
    nodeId: root.id,
    summary: {
      nodesChecked: checked,
      nodesWithRawValues: nodesWithFindings,
      compliance: checked === 0 ? 1 : r2((checked - nodesWithFindings) / checked),
      findings: findings.length,
      fixable: findings.filter((f) => f.fixable === true).length,
      byRule: countByRule(findings),
      system: { colorVariables: index.colors.length, numberVariables: index.numbers.length, textStyles: index.textStyles.length },
      ...(walked.skippedInstances > 0 ? { instancesNotEntered: walked.skippedInstances } : {}),
    },
    findings: shown,
    ...(findings.length > shown.length ? { omittedFindings: findings.length - shown.length } : {}),
    ...(walked.truncated ? { truncated: true } : {}),
    ...(hint ? { hint } : {}),
  };
}

async function bind(d: Deviation, target: Variable | TextStyle): Promise<void> {
  const node = d.node;
  if (d.rule === "raw-color") {
    const key = d.field as ColorUse;
    const paints = [...((node as unknown as Record<ColorUse, readonly Paint[]>)[key] ?? [])];
    const paint = paints[d.index ?? 0];
    if (!paint || paint.type !== "SOLID") throw new Error("the paint changed since it was scanned");
    // Bind the colour on the paint as it is, so its opacity and blend mode stay.
    paints[d.index ?? 0] = figma.variables.setBoundVariableForPaint(paint, "color", target as Variable);
    (node as unknown as Record<ColorUse, Paint[]>)[key] = paints;
    return;
  }
  if (d.rule === "raw-number") {
    node.setBoundVariable(d.field as VariableBindableNodeField, target as Variable);
    return;
  }
  const text = node as TextNode;
  const style = target as TextStyle;
  await figma.loadFontAsync(style.fontName);
  await text.setTextStyleIdAsync(style.id);
}

/**
 * apply_design_system: bind raw values to the variable / text style that has
 * exactly that value. Never changes how anything looks — a value with no exact
 * match is left alone and reported. When several tokens share the value the
 * choice is ambiguous; those are skipped unless pickFirst:true.
 */
export async function applyDesignSystem(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  if (typeof p.nodeId !== "string" || p.nodeId.length === 0) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      "apply_design_system needs a nodeId — it rewrites bindings, so the scope is never implied.",
      "Pass the frame to bring into the system. Run audit_design_system first to see what would change.",
    );
  }
  const dryRun = p.dryRun === true;
  const pickFirst = p.pickFirst === true;
  const rules = Array.isArray(p.rules) ? new Set(p.rules.filter((r): r is string => typeof r === "string")) : null;
  const { root, deviations, walked, index } = await scan(p);

  const applied: Array<Record<string, unknown>> = [];
  const ambiguous: Array<Record<string, unknown>> = [];
  const failed: Array<Record<string, unknown>> = [];
  let noMatch = 0;
  const todo = deviations.filter((d) => !rules || rules.has(d.rule));
  for (let i = 0; i < todo.length; i++) {
    const d = todo[i]!;
    if (i % 50 === 0) ctx.progress(i, todo.length);
    const entry = { id: d.node.id, name: d.node.name, rule: d.rule, field: d.field, value: d.value };
    if (d.candidates.length === 0) {
      noMatch++;
      continue;
    }
    if (d.candidates.length > 1 && !pickFirst) {
      ambiguous.push({ ...entry, candidates: d.candidates.slice(0, 6).map((c) => c.name) });
      continue;
    }
    const target = d.candidates[0]!;
    try {
      if (!dryRun) await bind(d, target);
      applied.push({ ...entry, boundTo: target.name });
    } catch (e) {
      failed.push({ ...entry, error: e instanceof Error ? e.message : String(e) });
    }
  }

  const max = boundedInt(p.maxFindings, DEFAULT_MAX_FINDINGS, 2000);
  const hint = emptySystemHint(index);
  return {
    nodeId: root.id,
    dryRun,
    summary: {
      nodesChecked: walked.nodes.length,
      [dryRun ? "wouldApply" : "applied"]: applied.length,
      ambiguous: ambiguous.length,
      noMatch,
      failed: failed.length,
    },
    applied: applied.slice(0, max),
    ...(ambiguous.length > 0
      ? { ambiguous: ambiguous.slice(0, max), ambiguousHint: "Several tokens share these values. Bind the right one with applyVariable, or re-run with pickFirst:true to take the first candidate." }
      : {}),
    ...(failed.length > 0 ? { failed: failed.slice(0, max) } : {}),
    ...(noMatch > 0 ? { noMatchHint: `${noMatch} raw value(s) have no exact token; audit_design_system lists them.` } : {}),
    ...(walked.truncated ? { truncated: true } : {}),
    ...(hint ? { hint } : {}),
  };
}
