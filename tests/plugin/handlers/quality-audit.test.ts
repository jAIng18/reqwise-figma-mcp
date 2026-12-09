import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  a11yAudit,
  applyDesignSystem,
  auditDesignSystem,
  responsiveAudit,
} from "../../../src/plugin/handlers/quality-audit.js";
import { makeContext } from "../../../src/plugin/context.js";
import { ErrorCode } from "../../../src/shared/protocol.js";

/**
 * The quality audits against a mocked `figma` global. Each test builds the
 * smallest tree that has the problem, and one that does not.
 */

type Fake = Record<string, any>;

let nodes: Map<string, Fake>;
let seq: number;
let variables: Fake[];
let textStyles: Fake[];

const WHITE = { r: 1, g: 1, b: 1 };
const BLACK = { r: 0, g: 0, b: 0 };
const BLUE = { r: 0, g: 0, b: 1 };
const solid = (color: Fake, extra: Fake = {}) => ({ type: "SOLID", color, ...extra });

function ctx(params: Record<string, unknown>) {
  return makeContext(params, () => {});
}

function node(type: string, name: string, extra: Fake = {}, parent?: Fake): Fake {
  const n: Fake = {
    id: `${++seq}:1`,
    type,
    name,
    visible: true,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    parent: null,
    ...(type === "TEXT" ? {} : { children: [] }),
    setBoundVariable: vi.fn(function (this: Fake, field: string, v: Fake) {
      this.boundVariables = { ...(this.boundVariables ?? {}), [field]: { id: v.id } };
    }),
    ...extra,
  };
  nodes.set(n.id, n);
  if (parent) {
    parent.children.push(n);
    n.parent = parent;
  }
  return n;
}

function text(chars: string, extra: Fake = {}, parent?: Fake): Fake {
  return node(
    "TEXT",
    chars,
    {
      characters: chars,
      fontSize: 16,
      fontName: { family: "Inter", style: "Regular" },
      lineHeight: { unit: "AUTO" },
      fills: [solid(BLACK)],
      textStyleId: "",
      setTextStyleIdAsync: vi.fn(async function (this: Fake, id: string) {
        this.textStyleId = id;
      }),
      ...extra,
    },
    parent,
  );
}

function variable(name: string, resolvedType: string, value: unknown, scopes: string[] = []): Fake {
  const v = { id: `V:${name}`, name, resolvedType, scopes, variableCollectionId: "C:1", valuesByMode: { m1: value } };
  variables.push(v);
  return v;
}

beforeEach(() => {
  nodes = new Map();
  seq = 0;
  variables = [];
  textStyles = [];
  (globalThis as any).figma = {
    mixed: Symbol("mixed"),
    currentPage: { id: "0:1", type: "PAGE", selection: [], children: [] },
    getNodeByIdAsync: vi.fn(async (id: string) => nodes.get(id) ?? null),
    loadFontAsync: vi.fn(async () => {}),
    getLocalTextStylesAsync: vi.fn(async () => textStyles),
    variables: {
      getLocalVariablesAsync: vi.fn(async () => variables),
      getVariableCollectionByIdAsync: vi.fn(async () => ({ id: "C:1", defaultModeId: "m1" })),
      getVariableByIdAsync: vi.fn(async (id: string) => variables.find((v) => v.id === id) ?? null),
      setBoundVariableForPaint: vi.fn((paint: Fake, field: string, v: Fake) => ({
        ...paint,
        boundVariables: { [field]: { type: "VARIABLE_ALIAS", id: v.id } },
      })),
    },
  };
});

describe("a11y_audit", () => {
  it("flags low-contrast text and passes readable text", async () => {
    const screen = node("FRAME", "Screen", { fills: [solid(WHITE)] });
    text("Readable", {}, screen);
    const faint = text("Faint", { fills: [solid({ r: 0.8, g: 0.8, b: 0.8 })] }, screen);
    const res: any = await a11yAudit(ctx({ nodeId: screen.id }));
    expect(res.passed).toBe(false);
    expect(res.summary.byRule).toEqual({ contrast: 1 });
    expect(res.findings[0]).toMatchObject({ rule: "contrast", id: faint.id, required: 4.5, background: "#ffffff" });
  });

  it("counts a faded layer's opacity against its contrast", async () => {
    const screen = node("FRAME", "Screen", { fills: [solid(WHITE)] });
    const ghost = node("FRAME", "Disabled row", { opacity: 0.3 }, screen);
    text("Black but faded", {}, ghost);
    const res: any = await a11yAudit(ctx({ nodeId: screen.id }));
    expect(res.summary.byRule.contrast).toBe(1);
  });

  it("asks for more at AAA, and less of large text", async () => {
    const screen = node("FRAME", "Screen", { fills: [solid(WHITE)] });
    // #767676 on white is 4.54:1 — passes AA body text, fails AAA.
    const grey = { r: 0x76 / 255, g: 0x76 / 255, b: 0x76 / 255 };
    text("Body", { fills: [solid(grey)] }, screen);
    text("Headline", { fills: [solid(grey)], fontSize: 32 }, screen);
    expect(((await a11yAudit(ctx({ nodeId: screen.id }))) as any).passed).toBe(true);
    const aaa: any = await a11yAudit(ctx({ nodeId: screen.id, level: "AAA" }));
    expect(aaa.findings.map((f: Fake) => [f.name, f.required])).toEqual([["Body", 7]]);
  });

  it("flags a small touch target once, not again for the frame inside it", async () => {
    const screen = node("FRAME", "Screen", { fills: [solid(WHITE)] });
    const button = node("FRAME", "Button / Close", { width: 24, height: 24 }, screen);
    node("FRAME", "icon button inner", { width: 16, height: 16 }, button);
    const big = node("FRAME", "Button / Save", { width: 120, height: 48 }, screen);
    text("Save", {}, big);
    const res: any = await a11yAudit(ctx({ nodeId: screen.id }));
    expect(res.findings.filter((f: Fake) => f.rule === "touch-target").map((f: Fake) => f.id)).toEqual([button.id]);
    expect(res.summary.controls).toBe(3);
  });

  it("flags a prototype hotspot with no text and a default layer name", async () => {
    const screen = node("FRAME", "Screen", { fills: [solid(WHITE)] });
    const hot = node("FRAME", "Frame 12", { width: 48, height: 48, reactions: [{}] }, screen);
    node("FRAME", "Open settings", { width: 48, height: 48, reactions: [{}] }, screen);
    const res: any = await a11yAudit(ctx({ nodeId: screen.id }));
    expect(res.findings.filter((f: Fake) => f.rule === "unnamed-control").map((f: Fake) => f.id)).toEqual([hot.id]);
  });

  it("warns about tiny text and skips hidden layers", async () => {
    const screen = node("FRAME", "Screen", { fills: [solid(WHITE)] });
    text("fine print", { fontSize: 9 }, screen);
    text("hidden", { fontSize: 6, visible: false }, screen);
    const res: any = await a11yAudit(ctx({ nodeId: screen.id }));
    expect(res.summary.byRule).toEqual({ "small-text": 1 });
    expect(res.passed).toBe(true);
  });

  it("says when it stopped early", async () => {
    const screen = node("FRAME", "Screen", { fills: [solid(WHITE)] });
    for (let i = 0; i < 5; i++) text(`t${i}`, {}, screen);
    const res: any = await a11yAudit(ctx({ nodeId: screen.id, maxNodes: 3 }));
    expect(res.truncated).toBe(true);
    expect(res.summary.nodesChecked).toBe(3);
  });
});

describe("responsive_audit", () => {
  /** A 400px screen whose clone lays children out by a simple rule set. */
  function screenWith(children: Array<{ name: string; x: number; width: number; fill?: boolean }>): Fake {
    const build = (width: number, isCopy: boolean): Fake => {
      const s = node("FRAME", "Home", { width, height: 800, layoutMode: "VERTICAL" });
      s.absoluteBoundingBox = { x: 0, y: 0, width, height: 800 };
      for (const c of children) {
        const w = c.fill && isCopy ? width : c.width;
        node("FRAME", c.name, { width: w, absoluteBoundingBox: { x: c.x, y: 0, width: w, height: 40 } }, s);
      }
      return s;
    };
    const original = build(400, false);
    original.clone = vi.fn(() => {
      const copy = build(400, true);
      copy.remove = vi.fn(() => nodes.delete(copy.id));
      copy.resize = vi.fn((w: number) => {
        copy.width = w;
        copy.absoluteBoundingBox.width = w;
        copy.children.forEach((k: Fake, i: number) => {
          if (children[i]!.fill) {
            k.width = w;
            k.absoluteBoundingBox.width = w;
          }
        });
      });
      return copy;
    });
    original.resize = vi.fn();
    return original;
  }

  it("reports what overflows when narrow and what does not stretch when wide", async () => {
    const screen = screenWith([
      { name: "Header", x: 0, width: 400, fill: true },
      { name: "Banner", x: 0, width: 400 },
      { name: "Chip", x: 16, width: 80 },
    ]);
    const res: any = await responsiveAudit(ctx({ nodeId: screen.id, widths: [320, 800] }));
    expect(res.passed).toBe(false);
    const [narrow, wide] = res.results;
    expect(narrow.findings).toHaveLength(1);
    expect(narrow.findings[0]).toMatchObject({ rule: "overflow", name: "Banner", overflowBy: 80 });
    expect(wide.passed).toBe(true);
    expect(wide.findings).toHaveLength(1);
    expect(wide.findings[0]).toMatchObject({ rule: "does-not-stretch", name: "Banner" });
    expect(wide.findings[0].hint).toMatch(/FILL/);
    // The findings point at the ORIGINAL layers, and no copy is left behind.
    expect(nodes.get(narrow.findings[0].id)!.parent).toBe(screen);
    expect([...nodes.values()].filter((n) => n.name.startsWith("Home @"))).toEqual([]);
  });

  it("keeps the copies on request, and removes them even when the audit throws", async () => {
    const screen = screenWith([{ name: "Header", x: 0, width: 400, fill: true }]);
    const kept: any = await responsiveAudit(ctx({ nodeId: screen.id, width: 600, keep: true }));
    expect(nodes.get(kept.results[0].copyId)!.name).toBe("Home @ 600");

    const broken = screenWith([{ name: "Header", x: 0, width: 400 }]);
    let copy: Fake | undefined;
    const makeCopy = broken.clone;
    broken.clone = vi.fn(() => {
      copy = makeCopy();
      copy!.resize = vi.fn(() => {
        throw new Error("cannot resize");
      });
      return copy;
    });
    await expect(responsiveAudit(ctx({ nodeId: broken.id, width: 600 }))).rejects.toThrow("cannot resize");
    expect(copy!.remove).toHaveBeenCalled();
  });

  it("rejects a node that is not a frame, and widths that are not numbers", async () => {
    const t = text("hello");
    await expect(responsiveAudit(ctx({ nodeId: t.id }))).rejects.toMatchObject({ code: ErrorCode.INVALID_PARAMS });
    const screen = screenWith([]);
    await expect(responsiveAudit(ctx({ nodeId: screen.id, widths: ["wide"] }))).rejects.toMatchObject({
      code: ErrorCode.INVALID_PARAMS,
    });
  });
});

describe("design-system compliance", () => {
  function card(): { root: Fake; label: Fake; inner: Fake } {
    const root = node("FRAME", "Card", {
      fills: [solid(BLUE, { opacity: 0.5 })],
      strokes: [],
      cornerRadius: 8,
      topLeftRadius: 8,
      topRightRadius: 8,
      bottomLeftRadius: 8,
      bottomRightRadius: 8,
      layoutMode: "VERTICAL",
      itemSpacing: 12,
      paddingLeft: 0,
      paddingRight: 0,
      paddingTop: 0,
      paddingBottom: 0,
    });
    const label = text("Title", { fills: [solid(BLACK)] }, root);
    const inner = node("INSTANCE", "Icon", { fills: [] }, root);
    node("FRAME", "inside the instance", { fills: [solid({ r: 1, g: 0, b: 0 })] }, inner);
    return { root, label, inner };
  }

  it("separates raw values the system can answer from ones it cannot", async () => {
    const { root, label } = card();
    variable("color/primary", "COLOR", { ...BLUE, a: 1 });
    variable("radius/md", "FLOAT", 8);
    textStyles.push({ id: "S:body", name: "Body", fontName: { family: "Inter", style: "Regular" }, fontSize: 16, lineHeight: { unit: "AUTO" } });

    const res: any = await auditDesignSystem(ctx({ nodeId: root.id }));
    const by = (rule: string, field?: string) =>
      res.findings.filter((f: Fake) => f.rule === rule && (!field || f.field === field));
    expect(by("raw-color", "fills").map((f: Fake) => [f.id, f.value, f.fixable, f.suggestion])).toEqual([
      [root.id, "#0000ff", true, "color/primary"],
      [label.id, "#000000", false, undefined],
    ]);
    expect(by("raw-number").map((f: Fake) => [f.field, f.fixable])).toEqual([
      ["topLeftRadius", true],
      ["topRightRadius", true],
      ["bottomLeftRadius", true],
      ["bottomRightRadius", true],
      ["itemSpacing", false],
    ]);
    expect(by("text-without-style")[0]).toMatchObject({ fixable: true, suggestion: "Body" });
    // The red frame lives inside an instance: that is the component's business.
    expect(res.findings.some((f: Fake) => f.value === "#ff0000")).toBe(false);
    expect(res.summary).toMatchObject({ instancesNotEntered: 1, fixable: 6 });
  });

  it("follows aliases and respects variable scopes", async () => {
    const { root } = card();
    const primitive = variable("blue/500", "COLOR", { ...BLUE, a: 1 }, ["STROKE_COLOR"]);
    variable("surface/brand", "COLOR", { type: "VARIABLE_ALIAS", id: primitive.id }, ["FRAME_FILL"]);
    const res: any = await auditDesignSystem(ctx({ nodeId: root.id, onlyFixable: true }));
    // The stroke-only primitive is not offered for a fill; the alias is.
    expect(res.findings.map((f: Fake) => [f.value, f.suggestion, f.alternatives])).toEqual([
      ["#0000ff", "surface/brand", undefined],
    ]);
  });

  it("says so when the file has no system at all", async () => {
    const { root } = card();
    const res: any = await auditDesignSystem(ctx({ nodeId: root.id }));
    expect(res.hint).toMatch(/no local variables or text styles/);
  });

  it("apply binds exact matches and keeps the paint's opacity", async () => {
    const { root, label } = card();
    const primary = variable("color/primary", "COLOR", { ...BLUE, a: 1 });
    const radius = variable("radius/md", "FLOAT", 8);
    textStyles.push({ id: "S:body", name: "Body", fontName: { family: "Inter", style: "Regular" }, fontSize: 16, lineHeight: { unit: "AUTO" } });

    const res: any = await applyDesignSystem(ctx({ nodeId: root.id }));
    expect(res.summary).toMatchObject({ applied: 6, ambiguous: 0, noMatch: 2, failed: 0 });
    expect(root.fills[0]).toMatchObject({ opacity: 0.5, boundVariables: { color: { id: primary.id } } });
    expect(root.setBoundVariable).toHaveBeenCalledWith("topLeftRadius", radius);
    expect(label.textStyleId).toBe("S:body");
    // The black text had no token: untouched.
    expect(label.fills[0].boundVariables).toBeUndefined();

    // A second run finds nothing left to bind.
    const again: any = await applyDesignSystem(ctx({ nodeId: root.id }));
    expect(again.summary.applied).toBe(0);
  });

  it("apply skips an ambiguous value unless told to pick, and dryRun writes nothing", async () => {
    const { root } = card();
    variable("color/primary", "COLOR", { ...BLUE, a: 1 });
    variable("color/link", "COLOR", { ...BLUE, a: 1 });

    const dry: any = await applyDesignSystem(ctx({ nodeId: root.id, dryRun: true, pickFirst: true }));
    expect(dry.summary.wouldApply).toBe(1);
    expect(root.fills[0].boundVariables).toBeUndefined();

    const careful: any = await applyDesignSystem(ctx({ nodeId: root.id }));
    expect(careful.summary).toMatchObject({ applied: 0, ambiguous: 1 });
    expect(careful.ambiguous[0].candidates).toEqual(["color/link", "color/primary"]);

    const picked: any = await applyDesignSystem(ctx({ nodeId: root.id, pickFirst: true, rules: ["raw-color"] }));
    expect(picked.applied[0]).toMatchObject({ boundTo: "color/link" });
  });

  it("apply refuses to run without an explicit scope", async () => {
    await expect(applyDesignSystem(ctx({}))).rejects.toMatchObject({ code: ErrorCode.INVALID_PARAMS });
  });
});
