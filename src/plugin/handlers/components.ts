/// <reference types="@figma/plugin-typings" />
/**
 * Component and instance operations.
 *
 * Everything here is a thin, defensive layer over the public Figma Plugin API
 * (createInstance, combineAsVariants, addComponentProperty, setProperties,
 * detachInstance, ...). The value it adds is the part the raw API leaves to the
 * caller: resolving a component by id / key / name, resolving property names
 * without their "#12:3" suffix, applying variant switches before the other
 * properties, and failing with a hint instead of a silent no-op.
 */
import { ErrorCode } from "../../shared/protocol.js";
import { HandlerContext, findNode, requireNode } from "../context.js";
import { err } from "../errors.js";
import { insertInto, resolveParent } from "../insert.js";
import { InsertAt } from "../layout-math.js";
import { keepClearOnCanvas } from "../keep-clear.js";
import { plainValue, readComponentPropertyDefinitions, serializeNode } from "../serialize.js";
import {
  buildOverrideSummary,
  flattenComponentProperties,
  planPropertyPatch,
  resolvePropertyKey,
  type ComponentPropertyEntry,
  type OverrideSummary,
} from "../edit-util.js";
import { create } from "./create.js";

type AnyComponent = ComponentNode | ComponentSetNode;

const IMPORT_TIMEOUT_MS = 10_000;
const DEFAULT_FIND_LIMIT = 20;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

function pageNameOf(node: BaseNode): string | undefined {
  let cur: BaseNode | null = node;
  while (cur && cur.type !== "PAGE") cur = cur.parent;
  return cur ? cur.name : undefined;
}

function isVariant(node: BaseNode): boolean {
  return node.type === "COMPONENT" && node.parent?.type === "COMPONENT_SET";
}

/** Every local component and component set, across all pages. */
async function allLocalComponents(): Promise<AnyComponent[]> {
  await figma.loadAllPagesAsync?.();
  return figma.root.findAllWithCriteria({ types: ["COMPONENT", "COMPONENT_SET"] }) as AnyComponent[];
}

/** What a caller means by a component "name": the set, or a standalone component. */
function isTopLevel(node: AnyComponent): boolean {
  return node.type === "COMPONENT_SET" || !isVariant(node);
}

interface NameMatch {
  matches: AnyComponent[];
  /** How the matches were found; "none" when there are none. */
  by: "exact" | "case-insensitive" | "contains" | "none";
}

/** Exact name first, then case-insensitive, then substring — the first tier that hits wins. */
function matchByName(nodes: AnyComponent[], name: string, allowContains: boolean): NameMatch {
  const top = nodes.filter(isTopLevel);
  const exact = top.filter((n) => n.name === name);
  if (exact.length > 0) return { matches: exact, by: "exact" };
  const lower = name.trim().toLowerCase();
  const ci = top.filter((n) => n.name.trim().toLowerCase() === lower);
  if (ci.length > 0) return { matches: ci, by: "case-insensitive" };
  if (allowContains) {
    const contains = top.filter((n) => n.name.toLowerCase().includes(lower));
    if (contains.length > 0) return { matches: contains, by: "contains" };
  }
  return { matches: [], by: "none" };
}

function summarize(node: AnyComponent): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: node.id,
    name: node.name,
    type: node.type,
    key: node.key,
  };
  const page = pageNameOf(node);
  if (page) out.pageName = page;
  if (node.type === "COMPONENT_SET") {
    out.variantCount = node.children.length;
    const def = node.defaultVariant;
    if (def) out.defaultVariantId = def.id;
  }
  const defs = readComponentPropertyDefinitions(node);
  if (defs && Object.keys(defs).length > 0) out.properties = Object.keys(defs);
  return out;
}

/** Race a library import against a timeout: an unpublished key never settles. */
async function importByKey(key: string): Promise<AnyComponent | null> {
  const raced = async <T>(p: Promise<T>): Promise<T | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    p.catch(() => {});
    try {
      return await Promise.race([
        p,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), IMPORT_TIMEOUT_MS);
        }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const comp = await raced(figma.importComponentByKeyAsync(key));
  if (comp) return comp;
  return raced(figma.importComponentSetByKeyAsync(key));
}

/**
 * Resolve the component a caller is pointing at: by node id, by key (local
 * first, then a published library), or by name. Ambiguous names throw with the
 * candidates listed — picking one silently is how the wrong button ships.
 */
async function resolveComponent(p: Record<string, unknown>, opName: string): Promise<AnyComponent> {
  const id = nonEmptyString(p.componentId) ?? nonEmptyString(p.nodeId) ?? nonEmptyString(p.id);
  if (id) {
    const node = await findNode(id);
    if (node && (node.type === "COMPONENT" || node.type === "COMPONENT_SET")) return node;
    if (node && node.type === "INSTANCE") {
      const main = await node.getMainComponentAsync();
      if (main) return main;
    }
    throw err(
      node ? ErrorCode.INVALID_PARAMS : ErrorCode.NODE_NOT_FOUND,
      node ? `Node "${id}" is a ${node.type}, not a component.` : `No component with id "${id}".`,
      "Pass a COMPONENT / COMPONENT_SET id (find_component or get_components list them), or use name / key instead.",
    );
  }

  const key = nonEmptyString(p.key);
  if (key) {
    const local = (await allLocalComponents()).find((n) => n.key === key);
    if (local) return local;
    const imported = await importByKey(key);
    if (imported) return imported;
    throw err(
      ErrorCode.NODE_NOT_FOUND,
      `No component with key "${key}" in this file or in an enabled library.`,
      "The key must be a local component's key, or belong to a PUBLISHED library enabled under Assets → Libraries.",
    );
  }

  const name = nonEmptyString(p.name) ?? nonEmptyString(p.componentName);
  if (name) {
    const { matches } = matchByName(await allLocalComponents(), name, false);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      throw err(
        ErrorCode.INVALID_PARAMS,
        `${matches.length} components are named "${name}".`,
        `Pass componentId instead. Candidates: ${matches
          .slice(0, 8)
          .map((m) => `${m.id} (${pageNameOf(m) ?? "?"})`)
          .join(", ")}.`,
      );
    }
    throw err(
      ErrorCode.NODE_NOT_FOUND,
      `No local component named "${name}".`,
      "Call find_component with a query to see near matches, or find_or_create_component to make it.",
    );
  }

  throw err(
    ErrorCode.INVALID_PARAMS,
    `${opName} needs a component: pass componentId, key or name.`,
    "Component ids come from find_component / get_components.",
  );
}

async function requireInstance(id: unknown, opName: string): Promise<InstanceNode> {
  const node = await requireNode(id);
  if (node.type !== "INSTANCE") {
    throw err(
      ErrorCode.INVALID_PARAMS,
      `${opName} needs an INSTANCE; "${node.id}" is a ${node.type}.`,
      "Pass the id of a component instance (instantiate returns one).",
    );
  }
  return node;
}

/**
 * The node that OWNS component property definitions: a standalone component or
 * a component set. A variant is redirected to its set — Figma throws when the
 * definitions are touched on the variant itself.
 */
async function requireDefinitionOwner(id: unknown, opName: string): Promise<AnyComponent> {
  const node = await requireNode(id);
  if (node.type === "COMPONENT_SET") return node;
  if (node.type === "COMPONENT") {
    return isVariant(node) ? (node.parent as ComponentSetNode) : node;
  }
  throw err(
    ErrorCode.INVALID_PARAMS,
    `${opName} needs a COMPONENT or COMPONENT_SET; "${node.id}" is a ${node.type}.`,
    "Turn the node into a component first (componentize), or pass the component's id.",
  );
}

function definitionsOf(owner: AnyComponent): Record<string, ComponentPropertyEntry> {
  return (readComponentPropertyDefinitions(owner) ?? {}) as Record<string, ComponentPropertyEntry>;
}

function figmaFailure(e: unknown, what: string, hint: string): Error {
  return err(ErrorCode.INVALID_PARAMS, `${what}: ${e instanceof Error ? e.message : String(e)}`, hint);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** find_component: local components by name / query, or by key. */
export async function findComponent(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const key = nonEmptyString(p.key);
  const query = nonEmptyString(p.name) ?? nonEmptyString(p.query);
  if (!key && !query) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      "find_component needs a name (or query) or a key.",
      "To list everything, call get_components.",
    );
  }
  const all = await allLocalComponents();
  let found: AnyComponent[];
  let by: string;
  if (key) {
    found = all.filter((n) => n.key === key);
    by = "key";
  } else {
    const m = matchByName(all, query!, p.exact !== true);
    found = m.matches;
    by = m.by;
  }
  const limit =
    typeof p.limit === "number" && p.limit > 0 ? Math.floor(p.limit) : DEFAULT_FIND_LIMIT;
  const components = found.slice(0, limit).map(summarize);
  return {
    count: components.length,
    total: found.length,
    matchedBy: by,
    components,
    ...(found.length === 0
      ? { hint: "No match. get_components lists every local component; find_or_create_component makes one." }
      : {}),
  };
}

/** get_instance_overrides: what this instance changed relative to its main component. */
export async function getInstanceOverrides(ctx: HandlerContext): Promise<unknown> {
  const inst = await requireInstance(ctx.params.nodeId ?? ctx.params.id, "get_instance_overrides");
  const main = await inst.getMainComponentAsync();
  const overrides = (inst.overrides ?? []).map((o) => ({
    id: o.id,
    fields: [...(o.overriddenFields ?? [])],
  }));
  const summary = buildOverrideSummary({
    sourceInstanceId: inst.id,
    mainComponentId: main ? main.id : null,
    overriddenNodeIds: overrides.map((o) => o.id),
    componentProperties: flattenComponentProperties(
      inst.componentProperties as Record<string, { type?: string; value?: unknown }>,
    ),
    exposedInstanceIds: (inst.exposedInstances ?? []).map((n) => n.id),
  });
  return { ...summary, mainComponentName: main ? main.name : null, overrides };
}

// ---------------------------------------------------------------------------
// Instances
// ---------------------------------------------------------------------------

interface AppliedProperties {
  applied: Record<string, unknown>;
}

/**
 * Apply a {name: value} patch to an instance.
 *
 * Nothing is written unless every name resolves: a half-applied patch leaves
 * the instance in a state nobody asked for. Variant properties go first, in
 * their own call, because switching a variant re-reads the instance from a
 * different main component — the remaining names are resolved again after it.
 */
function applyProperties(inst: InstanceNode, patch: Record<string, unknown>): AppliedProperties {
  const applied: Record<string, unknown> = {};
  if (Object.keys(patch).length === 0) return { applied };

  const live = (): Record<string, ComponentPropertyEntry> =>
    (inst.componentProperties ?? {}) as Record<string, ComponentPropertyEntry>;
  const fail = (failed: Array<{ name: string; error: string; candidates?: string[] }>, when: string) => {
    const lines = failed.map((f) => `${f.name}: ${f.error}`).join(" ");
    const candidates = [...new Set(failed.flatMap((f) => f.candidates ?? []))];
    return err(
      ErrorCode.INVALID_PARAMS,
      `Could not set instance properties${when} — ${lines}`,
      candidates.length > 0
        ? `Available properties: ${candidates.join(", ")}.`
        : "Read the instance (get_node) or its component (get_component) for the property names and types.",
    );
  };

  const first = planPropertyPatch(live(), patch);
  if (first.failed.length > 0) throw fail(first.failed, "; nothing was changed");

  if (first.variants.length > 0) {
    const values: Record<string, string | boolean | VariableAlias> = {};
    for (const v of first.variants) values[v.key] = v.value as string | boolean | VariableAlias;
    try {
      inst.setProperties(values);
    } catch (e) {
      throw figmaFailure(
        e,
        "Figma rejected the variant switch; nothing was changed",
        "That combination of variant values may not exist — get_component lists the variants.",
      );
    }
    for (const v of first.variants) applied[v.key] = v.value;
  }

  if (first.rest.length > 0) {
    const restPatch: Record<string, unknown> = {};
    for (const r of first.rest) restPatch[r.name] = r.value;
    const second = first.variants.length > 0 ? planPropertyPatch(live(), restPatch) : first;
    if (second.failed.length > 0) {
      throw fail(second.failed, " after the variant switch (the variant WAS switched; that variant lacks them)");
    }
    const values: Record<string, string | boolean | VariableAlias> = {};
    for (const r of second.rest) values[r.key] = r.value as string | boolean | VariableAlias;
    try {
      inst.setProperties(values);
    } catch (e) {
      throw figmaFailure(
        e,
        "Figma rejected the property values",
        "TEXT takes a string, BOOLEAN true/false, INSTANCE_SWAP the node id of a component.",
      );
    }
    for (const r of second.rest) applied[r.key] = r.value;
  }
  return { applied };
}

function propertyPatchOf(p: Record<string, unknown>): Record<string, unknown> {
  const raw = p.properties ?? p.props;
  if (raw === undefined || raw === null) return {};
  if (!isObject(raw)) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      "properties must be an object of { propertyName: value }.",
      'Example: { "State": "Hover", "Label": "Save", "Show icon": false }.',
    );
  }
  return raw;
}

/** instantiate: place an instance of a component (by id, key or name). */
export async function instantiate(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const target = await resolveComponent(p, "instantiate");
  const patch = propertyPatchOf(p);

  let main: ComponentNode;
  if (target.type === "COMPONENT_SET") {
    const def = target.defaultVariant ?? (target.children.find((c) => c.type === "COMPONENT") as ComponentNode | undefined);
    if (!def) {
      throw err(
        ErrorCode.INVALID_PARAMS,
        `Component set "${target.name}" has no variants to instantiate.`,
        "Add a variant to the set first (create_variants).",
      );
    }
    main = def;
  } else {
    main = target;
  }

  const inst = main.createInstance();
  try {
    if (p.parentId !== undefined) {
      const parent = await resolveParent(p.parentId);
      insertInto(parent, inst, p.insertAt as InsertAt | undefined);
    }
    if (typeof p.name === "string") inst.name = p.name;
    if (typeof p.x === "number") inst.x = p.x;
    if (typeof p.y === "number") inst.y = p.y;
    const { applied } = applyProperties(inst, patch);
    keepClearOnCanvas(inst, p, ctx);
    const current = await inst.getMainComponentAsync();
    return {
      id: inst.id,
      mainComponentId: current ? current.id : main.id,
      ...(target.type === "COMPONENT_SET" ? { componentSetId: target.id } : {}),
      ...(Object.keys(applied).length > 0 ? { applied } : {}),
      node: serializeNode(inst, "compact"),
    };
  } catch (e) {
    // A failed instantiate must not leave a stray instance on the canvas.
    try {
      inst.remove();
    } catch {
      /* already gone */
    }
    throw e;
  }
}

/** set_instance_properties: patch an instance's component properties by name. */
export async function setInstanceProperties(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const inst = await requireInstance(p.nodeId ?? p.id, "set_instance_properties");
  const patch = propertyPatchOf(p);
  if (Object.keys(patch).length === 0) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      "set_instance_properties needs a non-empty properties object.",
      `Available: ${Object.keys(inst.componentProperties ?? {}).join(", ") || "(this instance has no properties)"}.`,
    );
  }
  const { applied } = applyProperties(inst, patch);
  const main = await inst.getMainComponentAsync();
  return {
    id: inst.id,
    mainComponentId: main ? main.id : null,
    applied,
    properties: flattenComponentProperties(
      inst.componentProperties as Record<string, { type?: string; value?: unknown }>,
    ),
  };
}

/** detach_instance: turn an instance into a plain frame. Returns the frame. */
export async function detachInstance(ctx: HandlerContext): Promise<unknown> {
  const inst = await requireInstance(ctx.params.nodeId ?? ctx.params.id, "detach_instance");
  const oldId = inst.id;
  let frame: FrameNode;
  try {
    frame = inst.detachInstance();
  } catch (e) {
    throw figmaFailure(
      e,
      "Could not detach the instance",
      "An instance nested inside another instance cannot be detached on its own — detach the outer one first.",
    );
  }
  if (frame.id !== oldId) ctx.warn(`The detached frame has a new id: ${oldId} → ${frame.id}.`);
  return { id: frame.id, previousId: oldId, node: serializeNode(frame, "compact") };
}

/** reset_instance_overrides: drop every override, back to the main component. */
export async function resetInstanceOverrides(ctx: HandlerContext): Promise<unknown> {
  const inst = await requireInstance(ctx.params.nodeId ?? ctx.params.id, "reset_instance_overrides");
  const before = (inst.overrides ?? []).length;
  const legacy = inst as unknown as { removeOverrides?: () => void };
  if (typeof inst.resetOverrides === "function") inst.resetOverrides();
  else if (typeof legacy.removeOverrides === "function") legacy.removeOverrides();
  else {
    throw err(
      ErrorCode.UNSUPPORTED_OPERATION,
      "This Figma version cannot reset instance overrides from a plugin.",
      "Update Figma, or reset the instance by hand (right-click → Reset all changes).",
    );
  }
  return { id: inst.id, clearedOverrides: before, remaining: (inst.overrides ?? []).length };
}

/** expose_nested_instance: surface a nested instance's properties on its parent component. */
export async function exposeNestedInstance(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const inst = await requireInstance(p.nodeId ?? p.id, "expose_nested_instance");
  const exposed = p.exposed !== false;
  try {
    inst.isExposedInstance = exposed;
  } catch (e) {
    throw figmaFailure(
      e,
      "Could not change the exposed state",
      "Only an instance that sits directly inside a COMPONENT (not inside another instance) can be exposed.",
    );
  }
  return { id: inst.id, exposed: inst.isExposedInstance };
}

/** Fields copied per overridden layer by set_instance_overrides. */
const COPYABLE_FIELDS = ["visible", "opacity", "fills", "strokes", "characters"] as const;

/** A nested layer's id inside an instance is "I<instanceId>;<path>". */
function nestedIdFor(sourceInstanceId: string, targetInstanceId: string, nestedId: string): string | null {
  const prefix = `I${sourceInstanceId};`;
  if (!nestedId.startsWith(prefix)) return null;
  return `I${targetInstanceId};${nestedId.slice(prefix.length)}`;
}

async function copyField(from: SceneNode, to: SceneNode, field: string): Promise<void> {
  if (field === "characters") {
    if (from.type !== "TEXT" || to.type !== "TEXT") throw new Error("not a text layer");
    const font = to.fontName;
    if (font === figma.mixed) throw new Error("mixed fonts");
    await figma.loadFontAsync(font);
    to.characters = from.characters;
    return;
  }
  (to as unknown as Record<string, unknown>)[field] = (from as unknown as Record<string, unknown>)[field];
}

/**
 * set_instance_overrides: make target instances look like a source instance.
 *
 * The source is a live instance (sourceId) or the summary get_instance_overrides
 * returned. Component properties always carry over; layer-level overrides
 * (visibility, opacity, fills, strokes, text) carry over when the source is
 * still on the canvas, since their values are read from it.
 */
export async function setInstanceOverrides(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const targetIds = Array.isArray(p.targetIds)
    ? p.targetIds.filter((x): x is string => typeof x === "string" && x.length > 0)
    : nonEmptyString(p.nodeId)
      ? [p.nodeId as string]
      : [];
  if (targetIds.length === 0) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      "set_instance_overrides needs a target: nodeId or targetIds.",
      "Targets are the instances that should receive the overrides.",
    );
  }

  let summary: OverrideSummary | null = null;
  const given = p.overrides ?? p.source;
  if (isObject(given) && isObject(given.componentProperties)) {
    summary = given as unknown as OverrideSummary;
  }
  const sourceId = nonEmptyString(p.sourceId) ?? nonEmptyString(summary?.sourceInstanceId);
  const sourceNode = sourceId ? await findNode(sourceId) : null;
  const source = sourceNode && sourceNode.type === "INSTANCE" ? sourceNode : null;
  if (!summary && !source) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      "set_instance_overrides needs a source: sourceId (an instance) or overrides (from get_instance_overrides).",
      "Call get_instance_overrides on the instance to copy from, then pass its result as overrides.",
    );
  }

  const sourceMain = source ? await source.getMainComponentAsync() : null;
  const mainId = sourceMain ? sourceMain.id : summary?.mainComponentId ?? null;
  const properties = source
    ? flattenComponentProperties(source.componentProperties as Record<string, { type?: string; value?: unknown }>)
    : { ...(summary!.componentProperties ?? {}) };
  const layerOverrides = source ? source.overrides ?? [] : [];
  if (!source && (summary?.overriddenNodeIds?.length ?? 0) > 0) {
    ctx.warn(
      "The source instance is no longer on the canvas, so only component properties were copied — layer-level overrides need the live source.",
    );
  }

  const results: Array<Record<string, unknown>> = [];
  for (let i = 0; i < targetIds.length; i++) {
    const id = targetIds[i]!;
    ctx.progress(i, targetIds.length);
    const entry: Record<string, unknown> = { id };
    try {
      const target = await requireInstance(id, "set_instance_overrides");
      if (source && target.id === source.id) {
        entry.skipped = "source and target are the same instance";
        results.push(entry);
        continue;
      }
      const targetMain = await target.getMainComponentAsync();
      if (mainId && targetMain?.id !== mainId) {
        const main = sourceMain ?? (await findNode(mainId));
        if (main && main.type === "COMPONENT") {
          target.swapComponent(main);
          entry.swappedTo = main.id;
        }
      }

      // Only the properties this target actually has; the rest are reported.
      const available = (target.componentProperties ?? {}) as Record<string, ComponentPropertyEntry>;
      const usable: Record<string, unknown> = {};
      const missing: string[] = [];
      for (const [name, value] of Object.entries(properties)) {
        if (resolvePropertyKey(available, name).key) usable[name] = value;
        else missing.push(name);
      }
      entry.applied = applyProperties(target, usable).applied;
      if (missing.length > 0) entry.missingProperties = missing;

      let copied = 0;
      const skippedLayers: string[] = [];
      for (const o of layerOverrides) {
        const fields = (o.overriddenFields ?? []).filter((f) =>
          (COPYABLE_FIELDS as readonly string[]).includes(f),
        );
        if (fields.length === 0) continue;
        const targetLayerId = o.id === source!.id ? target.id : nestedIdFor(source!.id, target.id, o.id);
        const from = await findNode(o.id);
        const to = targetLayerId ? await findNode(targetLayerId) : null;
        if (!from || !to) {
          skippedLayers.push(o.id);
          continue;
        }
        for (const field of fields) {
          try {
            await copyField(from as SceneNode, to as SceneNode, field);
            copied++;
          } catch {
            skippedLayers.push(`${o.id}.${field}`);
          }
        }
      }
      if (layerOverrides.length > 0) entry.copiedLayerFields = copied;
      if (skippedLayers.length > 0) entry.skippedLayers = skippedLayers;
      entry.ok = true;
    } catch (e) {
      entry.ok = false;
      entry.error = e instanceof Error ? e.message : String(e);
    }
    results.push(entry);
  }
  const failed = results.filter((r) => r.ok === false).length;
  return { total: results.length, failed, results };
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

/** find_or_create_component: reuse the component with this name, or create it from a create spec. */
export async function findOrCreateComponent(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const name = nonEmptyString(p.name);
  if (!name) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      "find_or_create_component needs a name.",
      "The name is the identity: an existing component with it is reused, otherwise one is created from the rest of the spec.",
    );
  }
  const { matches } = matchByName(await allLocalComponents(), name, false);
  if (matches.length > 0) {
    if (matches.length > 1) {
      ctx.warn(`${matches.length} components are named "${name}"; the first one (${matches[0]!.id}) was used.`);
    }
    const found = matches[0]!;
    return { id: found.id, created: false, ...summarize(found) };
  }
  ctx.params = { ...p, type: "COMPONENT", name };
  const made = (await create(ctx)) as Record<string, unknown>;
  return { ...made, created: true };
}

/** componentize: turn an existing frame/group/shape into a component, in place. */
export async function componentize(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const node = await requireNode(p.nodeId ?? p.id);
  if (node.type === "COMPONENT" || node.type === "COMPONENT_SET") {
    return { id: node.id, alreadyComponent: true, node: serializeNode(node, "compact") };
  }
  if (node.type === "INSTANCE") {
    throw err(
      ErrorCode.INVALID_PARAMS,
      `"${node.id}" is an instance; a component cannot be made from one directly.`,
      "detach_instance first, then componentize the resulting frame — or edit its main component instead.",
    );
  }
  let comp: ComponentNode;
  try {
    comp = figma.createComponentFromNode(node);
  } catch (e) {
    throw figmaFailure(
      e,
      `Could not turn ${node.type} "${node.name}" into a component`,
      "A component cannot live inside an instance or another component — move the node out first.",
    );
  }
  if (typeof p.name === "string" && p.name.length > 0) comp.name = p.name;
  if (typeof p.description === "string") comp.description = p.description;
  return { id: comp.id, previousId: node.id, node: serializeNode(comp, "compact") };
}

/** "State=Hover, Size=L" — the name Figma reads variant properties from. */
function variantName(props: Record<string, unknown>): string {
  return Object.entries(props)
    .map(([k, v]) => `${k.trim()}=${String(v).trim()}`)
    .join(", ");
}

interface GridOptions {
  columns?: number;
  gap: number;
  padding: number;
}

/** Lay a component set's variants out as a grid and size the set around them. */
function arrangeGrid(set: ComponentSetNode, opts: GridOptions): { columns: number; rows: number } {
  const kids = set.children.filter((c) => "width" in c) as Array<SceneNode & LayoutMixin>;
  const n = kids.length;
  if (n === 0) return { columns: 0, rows: 0 };
  const columns = Math.max(1, Math.min(n, opts.columns ?? Math.ceil(Math.sqrt(n))));
  const rows = Math.ceil(n / columns);
  const colW: number[] = new Array(columns).fill(0);
  const rowH: number[] = new Array(rows).fill(0);
  kids.forEach((k, i) => {
    const c = i % columns;
    const r = Math.floor(i / columns);
    colW[c] = Math.max(colW[c]!, k.width);
    rowH[r] = Math.max(rowH[r]!, k.height);
  });
  const colX: number[] = [];
  let x = opts.padding;
  for (const w of colW) {
    colX.push(x);
    x += w + opts.gap;
  }
  const rowY: number[] = [];
  let y = opts.padding;
  for (const h of rowH) {
    rowY.push(y);
    y += h + opts.gap;
  }
  kids.forEach((k, i) => {
    k.x = colX[i % columns]!;
    k.y = rowY[Math.floor(i / columns)]!;
  });
  set.resizeWithoutConstraints(x - opts.gap + opts.padding, y - opts.gap + opts.padding);
  return { columns, rows };
}

function gridOptions(p: Record<string, unknown>): GridOptions {
  const num = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
  return {
    ...(typeof p.columns === "number" && p.columns >= 1 ? { columns: Math.floor(p.columns) } : {}),
    gap: num(p.gap, 24),
    padding: num(p.padding, 24),
  };
}

function applyArrangement(set: ComponentSetNode, p: Record<string, unknown>): Record<string, unknown> {
  const opts = gridOptions(p);
  if (set.layoutMode !== "NONE") {
    // The set already arranges itself; change its spacing, not its children.
    set.itemSpacing = opts.gap;
    if (set.layoutWrap === "WRAP") set.counterAxisSpacing = opts.gap;
    set.paddingLeft = set.paddingRight = set.paddingTop = set.paddingBottom = opts.padding;
    return { mode: "auto-layout", gap: opts.gap, padding: opts.padding };
  }
  return { mode: "grid", ...arrangeGrid(set, opts), gap: opts.gap, padding: opts.padding };
}

/**
 * create_variants: build a component set.
 *
 * Two shapes:
 *  - { componentIds: [...] }            combine existing components as they are named;
 *  - { nodeId, variants: [{State:"Default"}, {State:"Hover"}] }
 *                                       the base component becomes the first variant
 *                                       and is cloned for each of the others.
 * With an existing COMPONENT_SET as nodeId, the new variants are added to it.
 */
export async function createVariants(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const specs = Array.isArray(p.variants) ? p.variants : undefined;
  if (specs && specs.some((s) => !isObject(s) || Object.keys(s).length === 0)) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      "Each entry of variants must be a non-empty { property: value } object.",
      'Example: variants: [{ "State": "Default" }, { "State": "Hover" }].',
    );
  }

  let set: ComponentSetNode;
  const madeIds: string[] = [];

  if (Array.isArray(p.componentIds) && p.componentIds.length > 0) {
    const comps: ComponentNode[] = [];
    for (const id of p.componentIds) {
      const n = await requireNode(id);
      if (n.type !== "COMPONENT" || isVariant(n)) {
        throw err(
          ErrorCode.INVALID_PARAMS,
          `"${n.id}" is ${n.type === "COMPONENT" ? "already a variant of a set" : `a ${n.type}`}; create_variants combines standalone COMPONENTs.`,
          "componentize plain frames first. To add to an existing set, pass the set as nodeId with variants.",
        );
      }
      comps.push(n);
    }
    if (specs) {
      if (specs.length !== comps.length) {
        throw err(
          ErrorCode.INVALID_PARAMS,
          `variants has ${specs.length} entries for ${comps.length} componentIds.`,
          "Give one { property: value } object per component, in the same order — or omit variants to keep the names.",
        );
      }
      comps.forEach((c, i) => (c.name = variantName(specs[i] as Record<string, unknown>)));
    }
    const parent = p.parentId !== undefined ? await resolveParent(p.parentId) : (comps[0]!.parent as BaseNode & ChildrenMixin);
    try {
      set = figma.combineAsVariants(comps, parent);
    } catch (e) {
      throw figmaFailure(e, "Could not combine the components as variants", "Variant names must be unique and of the form Property=Value.");
    }
  } else {
    if (!specs || specs.length === 0) {
      throw err(
        ErrorCode.INVALID_PARAMS,
        "create_variants needs componentIds, or nodeId with a variants list.",
        'Example: createVariants(buttonId, { variants: [{ State: "Default" }, { State: "Hover" }] }).',
      );
    }
    const base = await requireNode(p.nodeId ?? p.id);
    if (base.type === "COMPONENT_SET") {
      set = base;
      const template = set.defaultVariant ?? (set.children[0] as ComponentNode | undefined);
      if (!template) {
        throw err(ErrorCode.INVALID_PARAMS, `Component set "${set.name}" is empty.`, "Pass a component as nodeId instead.");
      }
      const taken = new Set(set.children.map((c) => c.name));
      for (const s of specs) {
        const name = variantName(s as Record<string, unknown>);
        if (taken.has(name)) {
          ctx.warn(`Variant "${name}" already exists in the set; it was not duplicated.`);
          continue;
        }
        const copy = template.clone();
        copy.name = name;
        set.appendChild(copy);
        taken.add(name);
        madeIds.push(copy.id);
      }
    } else if (base.type === "COMPONENT" && !isVariant(base)) {
      const names = specs.map((s) => variantName(s as Record<string, unknown>));
      if (new Set(names).size !== names.length) {
        throw err(ErrorCode.INVALID_PARAMS, "variants contains duplicates.", "Each variant needs a distinct combination of values.");
      }
      const setName = nonEmptyString(p.name) ?? base.name;
      const parent = base.parent as BaseNode & ChildrenMixin;
      const comps: ComponentNode[] = [base];
      for (let i = 1; i < names.length; i++) {
        const copy = base.clone();
        parent.appendChild(copy);
        copy.name = names[i]!;
        comps.push(copy);
        madeIds.push(copy.id);
      }
      base.name = names[0]!;
      try {
        set = figma.combineAsVariants(comps, p.parentId !== undefined ? await resolveParent(p.parentId) : parent);
      } catch (e) {
        for (const c of comps.slice(1)) {
          try {
            c.remove();
          } catch {
            /* already gone */
          }
        }
        base.name = setName;
        throw figmaFailure(e, "Could not combine the variants", "Variant names must be of the form Property=Value.");
      }
      set.name = setName;
    } else {
      throw err(
        ErrorCode.INVALID_PARAMS,
        `create_variants needs a standalone COMPONENT or a COMPONENT_SET as nodeId; "${base.id}" is ${isVariant(base) ? "a variant — pass its set" : `a ${base.type}`}.`,
        "componentize a frame first, or pass the component set's id to add variants to it.",
      );
    }
  }

  if (typeof p.name === "string" && p.name.length > 0) set.name = p.name;
  const arrangement = p.arrange === false ? undefined : applyArrangement(set, p);
  keepClearOnCanvas(set, p, ctx);
  return {
    id: set.id,
    name: set.name,
    ...(madeIds.length > 0 ? { createdVariantIds: madeIds } : {}),
    variants: set.children.map((c) => ({ id: c.id, name: c.name })),
    properties: Object.keys(definitionsOf(set)),
    ...(arrangement ? { arrangement } : {}),
  };
}

/** arrange_component_set: tidy a set's variants into a grid. */
export async function arrangeComponentSet(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const node = await requireNode(p.nodeId ?? p.id);
  if (node.type !== "COMPONENT_SET") {
    throw err(
      ErrorCode.INVALID_PARAMS,
      `arrange_component_set needs a COMPONENT_SET; "${node.id}" is a ${node.type}.`,
      "Pass the id create_variants returned.",
    );
  }
  return { id: node.id, variantCount: node.children.length, ...applyArrangement(node, p) };
}

/** set_component_description: description (and documentation link) shown in the Assets panel. */
export async function setComponentDescription(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const node = await requireNode(p.nodeId ?? p.id);
  if (node.type !== "COMPONENT" && node.type !== "COMPONENT_SET") {
    throw err(
      ErrorCode.INVALID_PARAMS,
      `set_component_description needs a COMPONENT or COMPONENT_SET; "${node.id}" is a ${node.type}.`,
      "Pass a component id from find_component.",
    );
  }
  if (typeof p.description !== "string" && p.link === undefined) {
    throw err(ErrorCode.INVALID_PARAMS, "set_component_description needs a description string (or a link).", 'Pass "" to clear it.');
  }
  if (typeof p.description === "string") node.description = p.description;
  if (p.link !== undefined) {
    const link = nonEmptyString(p.link);
    try {
      node.documentationLinks = link ? [{ uri: link }] : [];
    } catch (e) {
      throw figmaFailure(e, "Figma rejected the documentation link", "Pass a full https:// URL, or null to clear it.");
    }
  }
  return {
    id: node.id,
    description: node.description,
    documentationLinks: plainValue(node.documentationLinks),
  };
}

const PROPERTY_TYPES = ["BOOLEAN", "TEXT", "INSTANCE_SWAP", "VARIANT"] as const;
type PropertyType = (typeof PROPERTY_TYPES)[number];

/** Which node field a property of each type drives when bound to a layer. */
const REFERENCE_FIELD: Partial<Record<PropertyType, "visible" | "characters" | "mainComponent">> = {
  BOOLEAN: "visible",
  TEXT: "characters",
  INSTANCE_SWAP: "mainComponent",
};

/** Is `node` inside `owner` (so a property of owner can drive it)? */
function isInside(node: BaseNode, owner: BaseNode): boolean {
  for (let cur: BaseNode | null = node.parent; cur; cur = cur.parent) {
    if (cur.id === owner.id) return true;
  }
  return false;
}

async function bindLayers(
  owner: AnyComponent,
  key: string,
  type: PropertyType,
  bindTo: unknown,
): Promise<{ bound: string[]; failed: Array<{ id: string; error: string }> }> {
  const ids = (Array.isArray(bindTo) ? bindTo : [bindTo]).filter(
    (x): x is string => typeof x === "string" && x.length > 0,
  );
  const field = REFERENCE_FIELD[type];
  const bound: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  for (const id of ids) {
    try {
      if (!field) throw new Error(`${type} properties cannot be bound to a layer`);
      const layer = await findNode(id);
      if (!layer) throw new Error("no such node");
      if (!isInside(layer, owner)) throw new Error(`not inside "${owner.name}"`);
      if (field === "characters" && layer.type !== "TEXT") throw new Error("TEXT properties bind to TEXT layers");
      if (field === "mainComponent" && layer.type !== "INSTANCE") throw new Error("INSTANCE_SWAP properties bind to INSTANCE layers");
      const scene = layer as SceneNode;
      scene.componentPropertyReferences = { ...(scene.componentPropertyReferences ?? {}), [field]: key };
      bound.push(id);
    } catch (e) {
      failed.push({ id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { bound, failed };
}

/**
 * add_component_property: add a BOOLEAN / TEXT / INSTANCE_SWAP / VARIANT
 * property, and optionally bind it to the layers it should drive (`bindTo`).
 */
export async function addComponentProperty(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const owner = await requireDefinitionOwner(p.nodeId ?? p.id, "add_component_property");
  const name = nonEmptyString(p.name);
  const type = String(p.type ?? "").toUpperCase() as PropertyType;
  if (!name || !PROPERTY_TYPES.includes(type)) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      "add_component_property needs a name and a type (BOOLEAN, TEXT, INSTANCE_SWAP or VARIANT).",
      'Example: addComponentProperty(id, { name: "Show icon", type: "BOOLEAN", defaultValue: true, bindTo: iconLayerId }).',
    );
  }
  if (type === "VARIANT" && owner.type !== "COMPONENT_SET") {
    throw err(
      ErrorCode.INVALID_PARAMS,
      "A VARIANT property can only be added to a COMPONENT_SET.",
      "Use create_variants to turn the component into a set.",
    );
  }

  let defaultValue = p.defaultValue ?? p.default;
  if (type === "BOOLEAN") {
    if (defaultValue === undefined) defaultValue = true;
    else if (defaultValue === "true" || defaultValue === "false") defaultValue = defaultValue === "true";
  }
  if (type === "TEXT" && defaultValue === undefined) defaultValue = "";
  if (type === "INSTANCE_SWAP" && typeof defaultValue === "string") {
    // Accept a component SET id too: Figma wants one concrete component.
    const target = await findNode(defaultValue);
    if (target?.type === "COMPONENT_SET") {
      const def = target.defaultVariant ?? (target.children[0] as ComponentNode | undefined);
      if (def) defaultValue = def.id;
    }
  }
  const valid =
    type === "BOOLEAN" ? typeof defaultValue === "boolean" : typeof defaultValue === "string" && (type === "TEXT" || defaultValue.length > 0);
  if (!valid) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      `defaultValue ${JSON.stringify(defaultValue)} does not fit a ${type} property.`,
      "BOOLEAN takes true/false, TEXT a string, INSTANCE_SWAP a component id, VARIANT the value existing variants get.",
    );
  }

  const options: { preferredValues?: InstanceSwapPreferredValue[] } = {};
  if (type === "INSTANCE_SWAP" && Array.isArray(p.preferredValues)) {
    options.preferredValues = p.preferredValues as InstanceSwapPreferredValue[];
  }
  let key: string;
  try {
    key = owner.addComponentProperty(name, type, defaultValue as string | boolean, options);
  } catch (e) {
    throw figmaFailure(e, `Could not add property "${name}"`, "The name may already be taken, or the default value may not be a valid component id.");
  }

  const result: Record<string, unknown> = { id: owner.id, key, name, type, defaultValue };
  if (p.bindTo !== undefined && p.bindTo !== null) {
    const { bound, failed } = await bindLayers(owner, key, type, p.bindTo);
    result.boundTo = bound;
    if (failed.length > 0) {
      result.bindFailed = failed;
      ctx.warn(`Property "${name}" was added, but ${failed.length} layer(s) could not be bound to it — see bindFailed.`);
    }
  }
  return result;
}

function resolveDefinitionKey(owner: AnyComponent, wanted: unknown, opName: string): string {
  const name = nonEmptyString(wanted);
  const defs = definitionsOf(owner);
  if (!name) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      `${opName} needs the property to change (property).`,
      `Properties on "${owner.name}": ${Object.keys(defs).join(", ") || "(none)"}.`,
    );
  }
  const match = resolvePropertyKey(defs, name);
  if (!match.key) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      (match.error ?? `No property "${name}".`).replace("on this instance", `on "${owner.name}"`),
      `Properties: ${(match.candidates ?? Object.keys(defs)).join(", ") || "(none)"}.`,
    );
  }
  return match.key;
}

/** edit_component_property: rename a property, or change its default / preferred values. */
export async function editComponentProperty(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const owner = await requireDefinitionOwner(p.nodeId ?? p.id, "edit_component_property");
  const key = resolveDefinitionKey(owner, p.property ?? p.key, "edit_component_property");
  const change: { name?: string; defaultValue?: string | boolean; preferredValues?: InstanceSwapPreferredValue[] } = {};
  const newName = nonEmptyString(p.newName) ?? nonEmptyString(p.name);
  if (newName) change.name = newName;
  const def = p.defaultValue ?? p.default;
  if (typeof def === "string" || typeof def === "boolean") change.defaultValue = def;
  if (Array.isArray(p.preferredValues)) change.preferredValues = p.preferredValues as InstanceSwapPreferredValue[];
  if (Object.keys(change).length === 0) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      "edit_component_property needs something to change: newName, defaultValue or preferredValues.",
      'Example: editComponentProperty(id, "Label", { newName: "Title" }).',
    );
  }
  let newKey: string;
  try {
    newKey = owner.editComponentProperty(key, change);
  } catch (e) {
    throw figmaFailure(e, `Could not edit property "${key}"`, "A VARIANT property can only be renamed; its values are the variants' names.");
  }
  return { id: owner.id, previousKey: key, key: newKey, definition: plainValue(definitionsOf(owner)[newKey]) };
}

/** delete_component_property: remove a BOOLEAN / TEXT / INSTANCE_SWAP property. */
export async function deleteComponentProperty(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const owner = await requireDefinitionOwner(p.nodeId ?? p.id, "delete_component_property");
  const key = resolveDefinitionKey(owner, p.property ?? p.key ?? p.name, "delete_component_property");
  try {
    owner.deleteComponentProperty(key);
  } catch (e) {
    throw figmaFailure(e, `Could not delete property "${key}"`, "A VARIANT property is removed by renaming or deleting the variants that use it.");
  }
  return { id: owner.id, deleted: key, remaining: Object.keys(definitionsOf(owner)) };
}
