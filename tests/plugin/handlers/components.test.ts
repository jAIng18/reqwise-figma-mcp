import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  addComponentProperty,
  arrangeComponentSet,
  componentize,
  createVariants,
  deleteComponentProperty,
  detachInstance,
  editComponentProperty,
  findComponent,
  getInstanceOverrides,
  instantiate,
  resetInstanceOverrides,
  setInstanceOverrides,
  setInstanceProperties,
} from "../../../src/plugin/handlers/components.js";
import { makeContext } from "../../../src/plugin/context.js";
import { ErrorCode } from "../../../src/shared/protocol.js";

/**
 * Component / instance handlers against a mocked `figma` global.
 *
 * The contract under test is the part the raw Plugin API leaves to the caller:
 * a component is found by name without guessing between two, property names
 * work without their "#1:2" suffix, a variant switch happens BEFORE the other
 * properties, and a bad request changes nothing.
 */

type Fake = Record<string, any>;

let nodes: Map<string, Fake>;
let seq: number;
let page: Fake;

function ctx(params: Record<string, unknown>) {
  return makeContext(params, () => {});
}

function add<T extends Fake>(n: T, parent?: Fake): T {
  nodes.set(n.id, n);
  if (parent) {
    parent.children.push(n);
    (n as Fake).parent = parent;
  }
  return n;
}

function base(type: string, name: string, extra: Fake = {}): Fake {
  const id = extra.id ?? `${++seq}:1`;
  const n: Fake = {
    id,
    type,
    name,
    x: 0,
    y: 0,
    width: 100,
    height: 40,
    visible: true,
    children: [],
    parent: null,
    removed: false,
    remove() {
      this.removed = true;
      if (this.parent) this.parent.children = this.parent.children.filter((c: Fake) => c !== this);
      nodes.delete(this.id);
    },
    appendChild(c: Fake) {
      if (c.parent) c.parent.children = c.parent.children.filter((k: Fake) => k !== c);
      this.children.push(c);
      c.parent = this;
    },
    insertChild(i: number, c: Fake) {
      if (c.parent) c.parent.children = c.parent.children.filter((k: Fake) => k !== c);
      this.children.splice(i, 0, c);
      c.parent = this;
    },
    resizeWithoutConstraints(w: number, h: number) {
      this.width = w;
      this.height = h;
    },
    ...extra,
  };
  return n;
}

function frame(name: string, parent?: Fake, extra: Fake = {}): Fake {
  return add(base("FRAME", name, extra), parent);
}

/** An instance whose properties depend on which main component it points at. */
function makeInstance(main: Fake, propsFor: (m: Fake) => Fake): Fake {
  const inst = base("INSTANCE", main.name, {
    main,
    overrides: [],
    exposedInstances: [],
    isExposedInstance: false,
    values: {} as Fake,
    setProperties: vi.fn(function (this: Fake, patch: Fake) {
      for (const [k, v] of Object.entries(patch)) {
        if (!(k in this.componentProperties)) throw new Error(`no property ${k}`);
        if (this.componentProperties[k].type === "VARIANT") {
          const set = this.main.parent;
          const next = set.children.find((c: Fake) => c.name === `${k}=${v}`);
          if (!next) throw new Error(`no variant ${k}=${v}`);
          this.main = next;
        } else {
          this.values[k] = v;
        }
      }
    }),
    getMainComponentAsync: vi.fn(async function (this: Fake) {
      return this.main;
    }),
    swapComponent: vi.fn(function (this: Fake, m: Fake) {
      this.main = m;
    }),
    detachInstance: vi.fn(function (this: Fake) {
      const f = frame("Detached", this.parent ?? undefined);
      this.remove();
      return f;
    }),
    resetOverrides: vi.fn(function (this: Fake) {
      this.overrides = [];
    }),
  });
  Object.defineProperty(inst, "componentProperties", {
    get() {
      const defs = propsFor(this.main);
      const out: Fake = {};
      for (const [k, d] of Object.entries<Fake>(defs)) {
        out[k] = { type: d.type, value: k in this.values ? this.values[k] : d.value };
      }
      return out;
    },
  });
  return add(inst);
}

function component(name: string, parent?: Fake, extra: Fake = {}): Fake {
  const c = base("COMPONENT", name, {
    key: `key-${name}`,
    description: "",
    documentationLinks: [],
    componentPropertyDefinitions: {},
    createInstance: vi.fn(function (this: Fake) {
      return makeInstance(this, (m) => m.instanceProps ?? {});
    }),
    clone: vi.fn(function (this: Fake) {
      return component(this.name, undefined, { instanceProps: this.instanceProps });
    }),
    addComponentProperty: vi.fn(function (this: Fake, n: string, type: string, def: unknown) {
      const key = type === "VARIANT" ? n : `${n}#9:${Object.keys(this.componentPropertyDefinitions).length}`;
      this.componentPropertyDefinitions[key] = { type, defaultValue: def };
      return key;
    }),
    editComponentProperty: vi.fn(function (this: Fake, key: string, change: Fake) {
      const def = this.componentPropertyDefinitions[key];
      delete this.componentPropertyDefinitions[key];
      const next = change.name ? `${change.name}#${key.split("#")[1]}` : key;
      this.componentPropertyDefinitions[next] = { ...def, ...("defaultValue" in change ? { defaultValue: change.defaultValue } : {}) };
      return next;
    }),
    deleteComponentProperty: vi.fn(function (this: Fake, key: string) {
      delete this.componentPropertyDefinitions[key];
    }),
    ...extra,
  });
  return add(c, parent);
}

function componentSet(name: string, variants: Fake[], parent?: Fake): Fake {
  const set = add(
    base("COMPONENT_SET", name, {
      key: `key-${name}`,
      description: "",
      documentationLinks: [],
      layoutMode: "NONE",
      componentPropertyDefinitions: {},
      addComponentProperty: vi.fn(function (this: Fake, n: string, type: string, def: unknown) {
        const key = type === "VARIANT" ? n : `${n}#7:${Object.keys(this.componentPropertyDefinitions).length}`;
        this.componentPropertyDefinitions[key] = { type, defaultValue: def };
        return key;
      }),
    }),
    parent,
  );
  for (const v of variants) set.appendChild(v);
  Object.defineProperty(set, "defaultVariant", {
    get() {
      return this.children[0];
    },
  });
  return set;
}

/** A Button set (State=Default|Hover) with a Label text prop and a Show icon boolean. */
function buttonSet(parent: Fake = page): Fake {
  const props = (m: Fake): Fake => ({
    State: { type: "VARIANT", value: m.name.split("=")[1] },
    "Label#1:2": { type: "TEXT", value: "Button" },
    "Show icon#1:3": { type: "BOOLEAN", value: true },
  });
  const mk = (n: string) => component(n, undefined, { createInstance: vi.fn(function (this: Fake) { return makeInstance(this, props); }) });
  return componentSet("Button", [mk("State=Default"), mk("State=Hover")], parent);
}

function all(types: string[]): Fake[] {
  return [...nodes.values()].filter((n) => types.includes(n.type));
}

beforeEach(() => {
  nodes = new Map();
  seq = 0;
  // A FRAME-typed root keeps keepClearOnCanvas out of the way.
  page = add(base("FRAME", "Root", { id: "0:1" }));
  (globalThis as any).figma = {
    mixed: Symbol("mixed"),
    currentPage: page,
    root: { findAllWithCriteria: ({ types }: { types: string[] }) => all(types) },
    loadAllPagesAsync: vi.fn(async () => {}),
    getNodeByIdAsync: vi.fn(async (id: string) => nodes.get(id) ?? null),
    loadFontAsync: vi.fn(async () => {}),
    combineAsVariants: vi.fn((comps: Fake[], parent: Fake) => componentSet("Component 1", comps, parent)),
    createComponentFromNode: vi.fn((n: Fake) => {
      const c = component(n.name, n.parent ?? undefined);
      n.remove();
      return c;
    }),
  };
});

async function rejection(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected the handler to throw");
}

describe("find_component", () => {
  it("prefers an exact name over near matches, and never returns a variant on its own", async () => {
    buttonSet();
    component("Button / Icon", page);
    const res: any = await findComponent(ctx({ name: "button" }));
    expect(res.matchedBy).toBe("case-insensitive");
    expect(res.components.map((c: Fake) => c.name)).toEqual(["Button"]);
    expect(res.components[0]).toMatchObject({ type: "COMPONENT_SET", variantCount: 2 });
  });

  it("falls back to substring matching, unless exact is asked for", async () => {
    component("Card / Product", page);
    const loose: any = await findComponent(ctx({ query: "card" }));
    expect(loose.matchedBy).toBe("contains");
    expect(loose.count).toBe(1);
    const strict: any = await findComponent(ctx({ query: "card", exact: true }));
    expect(strict.count).toBe(0);
    expect(strict.hint).toMatch(/find_or_create_component/);
  });
});

describe("instantiate", () => {
  it("instantiates a set by name, switching the variant before the other properties", async () => {
    const set = buttonSet();
    const parent = frame("Screen", page);
    const res: any = await instantiate(
      ctx({ name: "Button", parentId: parent.id, properties: { Label: "Save", State: "Hover", "show icon": "false" } }),
    );
    const inst = nodes.get(res.id)!;
    expect(inst.parent).toBe(parent);
    expect(res.componentSetId).toBe(set.id);
    expect(res.mainComponentId).toBe(set.children[1].id);
    expect(inst.setProperties.mock.calls[0][0]).toEqual({ State: "Hover" });
    expect(inst.setProperties.mock.calls[1][0]).toEqual({ "Label#1:2": "Save", "Show icon#1:3": false });
    expect(res.applied).toEqual({ State: "Hover", "Label#1:2": "Save", "Show icon#1:3": false });
  });

  it("leaves nothing behind when a property name is wrong", async () => {
    buttonSet();
    const before = all(["INSTANCE"]).length;
    const e = await rejection(instantiate(ctx({ name: "Button", properties: { Lable: "Save" } })));
    expect(e.code).toBe(ErrorCode.INVALID_PARAMS);
    expect(e.hint).toContain("Label#1:2");
    expect(all(["INSTANCE"]).length).toBe(before);
  });

  it("refuses to guess between two components with the same name", async () => {
    component("Chip", page);
    component("Chip", page);
    const e = await rejection(instantiate(ctx({ name: "Chip" })));
    expect(e.code).toBe(ErrorCode.INVALID_PARAMS);
    expect(e.message).toMatch(/2 components are named "Chip"/);
  });

  it("says what a non-component id is", async () => {
    const f = frame("Plain", page);
    const e = await rejection(instantiate(ctx({ componentId: f.id })));
    expect(e.message).toMatch(/is a FRAME, not a component/);
  });
});

describe("set_instance_properties", () => {
  it("changes nothing when one of the names does not resolve", async () => {
    const set = buttonSet();
    const inst = set.children[0].createInstance();
    const e = await rejection(
      setInstanceProperties(ctx({ nodeId: inst.id, properties: { State: "Hover", Nope: 1 } })),
    );
    expect(e.code).toBe(ErrorCode.INVALID_PARAMS);
    expect(inst.setProperties).not.toHaveBeenCalled();
  });

  it("returns the live property values after the patch", async () => {
    const set = buttonSet();
    const inst = set.children[0].createInstance();
    const res: any = await setInstanceProperties(ctx({ nodeId: inst.id, properties: { Label: 42 } }));
    expect(res.properties["Label#1:2"]).toBe("42");
  });

  it("rejects a node that is not an instance", async () => {
    const f = frame("Plain", page);
    const e = await rejection(setInstanceProperties(ctx({ nodeId: f.id, properties: { a: "b" } })));
    expect(e.message).toMatch(/needs an INSTANCE/);
  });
});

describe("create_variants", () => {
  it("turns one component into a set: the base is the first variant, the rest are clones", async () => {
    const btn = component("Button", page);
    const res: any = await createVariants(
      ctx({ nodeId: btn.id, variants: [{ State: "Default" }, { State: "Hover" }, { State: "Disabled" }], columns: 2, gap: 10, padding: 20 }),
    );
    expect(res.name).toBe("Button");
    expect(res.variants.map((v: Fake) => v.name)).toEqual(["State=Default", "State=Hover", "State=Disabled"]);
    expect(res.variants[0].id).toBe(btn.id);
    expect(res.createdVariantIds).toHaveLength(2);
    // 2 columns of 100x40 with gap 10 and padding 20.
    const set = nodes.get(res.id)!;
    expect(set.children.map((c: Fake) => [c.x, c.y])).toEqual([[20, 20], [130, 20], [20, 70]]);
    expect([set.width, set.height]).toEqual([250, 130]);
  });

  it("adds variants to an existing set without duplicating one that is there", async () => {
    const set = buttonSet();
    const c = ctx({ nodeId: set.id, variants: [{ State: "Hover" }, { State: "Pressed" }] });
    const res: any = await createVariants(c);
    expect(res.variants.map((v: Fake) => v.name)).toEqual(["State=Default", "State=Hover", "State=Pressed"]);
    expect(c.warnings[0]).toMatch(/already exists/);
  });

  it("combines existing components, and rejects a plain frame", async () => {
    const a = component("Size=S", page);
    const b = component("Size=L", page);
    const res: any = await createVariants(ctx({ componentIds: [a.id, b.id], name: "Avatar" }));
    expect(res.name).toBe("Avatar");
    expect((globalThis as any).figma.combineAsVariants).toHaveBeenCalledOnce();

    const f = frame("Plain", page);
    const e = await rejection(createVariants(ctx({ componentIds: [f.id] })));
    expect(e.hint).toMatch(/componentize/);
  });

  it("arrange_component_set leaves an auto-layout set's children alone", async () => {
    const set = buttonSet();
    set.layoutMode = "HORIZONTAL";
    set.children[1].x = 999;
    const res: any = await arrangeComponentSet(ctx({ nodeId: set.id, gap: 8 }));
    expect(res.mode).toBe("auto-layout");
    expect(set.itemSpacing).toBe(8);
    expect(set.children[1].x).toBe(999);
  });
});

describe("component properties", () => {
  it("adds a boolean to the SET when given a variant, and binds the layer it drives", async () => {
    const set = buttonSet();
    const variant = set.children[0];
    const icon = frame("Icon", variant);
    const stray = frame("Elsewhere", page);
    const c = ctx({ nodeId: variant.id, name: "Show badge", type: "boolean", bindTo: [icon.id, stray.id] });
    const res: any = await addComponentProperty(c);
    expect(res.id).toBe(set.id);
    expect(set.addComponentProperty).toHaveBeenCalledWith("Show badge", "BOOLEAN", true, {});
    expect(icon.componentPropertyReferences).toEqual({ visible: res.key });
    expect(res.boundTo).toEqual([icon.id]);
    expect(res.bindFailed[0]).toMatchObject({ id: stray.id });
    expect(c.warnings).toHaveLength(1);
  });

  it("refuses a VARIANT property on a standalone component", async () => {
    const comp = component("Card", page);
    const e = await rejection(addComponentProperty(ctx({ nodeId: comp.id, name: "Size", type: "VARIANT", defaultValue: "M" })));
    expect(e.hint).toMatch(/create_variants/);
  });

  it("edits and deletes a property by its name without the # suffix", async () => {
    const comp = component("Card", page, { componentPropertyDefinitions: { "Title#4:0": { type: "TEXT", defaultValue: "Hi" } } });
    const edited: any = await editComponentProperty(ctx({ nodeId: comp.id, property: "title", newName: "Heading" }));
    expect(edited).toMatchObject({ previousKey: "Title#4:0", key: "Heading#4:0" });
    const gone: any = await deleteComponentProperty(ctx({ nodeId: comp.id, property: "Heading" }));
    expect(gone.remaining).toEqual([]);

    const e = await rejection(deleteComponentProperty(ctx({ nodeId: comp.id, property: "Heading" })));
    expect(e.code).toBe(ErrorCode.INVALID_PARAMS);
  });
});

describe("componentize / detach / reset", () => {
  it("componentize converts a frame and reports the id change", async () => {
    const f = frame("Card", page);
    const res: any = await componentize(ctx({ nodeId: f.id, description: "A card" }));
    expect(res.previousId).toBe(f.id);
    expect(nodes.get(res.id)!.type).toBe("COMPONENT");
    expect(nodes.get(res.id)!.description).toBe("A card");
  });

  it("componentize is a no-op on a component and refuses an instance", async () => {
    const comp = component("Card", page);
    expect(await componentize(ctx({ nodeId: comp.id }))).toMatchObject({ alreadyComponent: true });
    const inst = comp.createInstance();
    const e = await rejection(componentize(ctx({ nodeId: inst.id })));
    expect(e.hint).toMatch(/detach_instance/);
  });

  it("detach_instance returns the new frame and warns that the id changed", async () => {
    const inst = component("Card", page).createInstance();
    const c = ctx({ nodeId: inst.id });
    const res: any = await detachInstance(c);
    expect(res.previousId).toBe(inst.id);
    expect(nodes.get(res.id)!.type).toBe("FRAME");
    expect(c.warnings[0]).toContain(inst.id);
  });

  it("reset_instance_overrides reports how many overrides it cleared", async () => {
    const inst = component("Card", page).createInstance();
    inst.overrides = [{ id: inst.id, overriddenFields: ["opacity"] }];
    expect(await resetInstanceOverrides(ctx({ nodeId: inst.id }))).toMatchObject({ clearedOverrides: 1, remaining: 0 });
  });
});

describe("instance overrides", () => {
  it("reads a portable summary and applies it to another instance, layer fields included", async () => {
    const set = buttonSet();
    const source = set.children[0].createInstance();
    const target = set.children[0].createInstance();
    await setInstanceProperties(ctx({ nodeId: source.id, properties: { State: "Hover", Label: "Buy" } }));
    target.setProperties.mockClear();

    const srcLayer = add(base("FRAME", "bg", { id: `I${source.id};5:5`, opacity: 0.5 }));
    const dstLayer = add(base("FRAME", "bg", { id: `I${target.id};5:5`, opacity: 1 }));
    source.overrides = [
      { id: srcLayer.id, overriddenFields: ["opacity", "name"] },
      { id: source.id, overriddenFields: ["componentProperties"] },
    ];

    const summary: any = await getInstanceOverrides(ctx({ nodeId: source.id }));
    expect(summary).toMatchObject({
      sourceInstanceId: source.id,
      mainComponentId: set.children[1].id,
      overriddenNodeIds: [srcLayer.id, source.id],
    });
    expect(summary.componentProperties).toMatchObject({ State: "Hover", "Label#1:2": "Buy" });

    const res: any = await setInstanceOverrides(ctx({ nodeId: target.id, overrides: summary }));
    expect(res.failed).toBe(0);
    expect(res.results[0]).toMatchObject({ ok: true, swappedTo: set.children[1].id, copiedLayerFields: 1 });
    expect(target.values["Label#1:2"]).toBe("Buy");
    expect(dstLayer.opacity).toBe(0.5);
    expect(dstLayer.name).toBe("bg");
  });

  it("needs both a target and a source", async () => {
    const inst = component("Card", page).createInstance();
    const e = await rejection(setInstanceOverrides(ctx({ nodeId: inst.id })));
    expect(e.message).toMatch(/needs a source/);
  });
});
