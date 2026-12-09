import { describe, expect, it } from "vitest";
import { executeWrite } from "../../src/server/executor.js";
import { SessionRegistry } from "../../src/server/session.js";
import { validateOperation } from "../../src/server/validate.js";
import { isProFeature } from "../../src/shared/editions.js";
import { OPERATIONS } from "../../src/shared/protocol.js";
import type { AnyOperation, BridgeResponse } from "../../src/shared/protocol.js";

/**
 * The component / instance methods as an agent writes them inside
 * figma_write: positional, the way the docs show them. What reaches the
 * plugin has to be the params object its handler reads.
 */
async function run(code: string): Promise<Array<{ op: AnyOperation; params: Record<string, unknown> }>> {
  const calls: Array<{ op: AnyOperation; params: Record<string, unknown> }> = [];
  const runOp = async (op: AnyOperation, params: Record<string, unknown>): Promise<BridgeResponse> => {
    calls.push({ op, params });
    return { id: "x", ok: true, result: { id: "9:9" } };
  };
  const res = await executeWrite(code, new SessionRegistry().get(), { runOp });
  expect(res.error).toBeUndefined();
  return calls;
}

describe("component methods in figma_write", () => {
  it("instantiate takes a node id or a name as its first argument", async () => {
    const calls = await run(`
      await figma.instantiate("12:34", { parentId: "1:2", properties: { State: "Hover" } });
      await figma.instantiate("Button / Primary", { x: 10 });
      await figma.instantiate({ key: "abc" });
    `);
    expect(calls[0]).toMatchObject({ op: "instantiate", params: { componentId: "12:34", parentId: "1:2", properties: { State: "Hover" } } });
    expect(calls[1]!.params).toMatchObject({ name: "Button / Primary", x: 10 });
    expect(calls[1]!.params.componentId).toBeUndefined();
    expect(calls[2]!.params).toMatchObject({ key: "abc" });
  });

  it("maps the positional shapes of the other methods", async () => {
    const calls = await run(`
      await figma.findComponent("Button");
      await figma.findOrCreateComponent("Card", { width: 320, height: 200 });
      await figma.createVariants("1:1", [{ State: "Default" }, { State: "Hover" }]);
      await figma.createVariants(["1:1", "1:2"], { name: "Avatar" });
      await figma.setInstanceProperties("5:5", { Label: "Save" });
      await figma.setProperties("5:5", { Label: "Save" });
      await figma.addComponentProperty("1:1", { name: "Show icon", type: "BOOLEAN" });
      await figma.editComponentProperty("1:1", "Label", { newName: "Title" });
      await figma.deleteComponentProperty("1:1", "Title");
      await figma.setComponentDescription("1:1", "A button");
      await figma.setInstanceOverrides(["5:6", "5:7"], "5:5");
      await figma.exposeNestedInstance("5:8", false);
      await figma.detachInstance("5:5");
    `);
    expect(calls.map((c) => [c.op, c.params])).toEqual([
      ["find_component", { name: "Button" }],
      ["find_or_create_component", expect.objectContaining({ name: "Card", width: 320, height: 200 })],
      ["create_variants", expect.objectContaining({ nodeId: "1:1", variants: [{ State: "Default" }, { State: "Hover" }] })],
      ["create_variants", expect.objectContaining({ componentIds: ["1:1", "1:2"], name: "Avatar" })],
      ["set_instance_properties", { nodeId: "5:5", properties: { Label: "Save" } }],
      ["set_instance_properties", { nodeId: "5:5", properties: { Label: "Save" } }],
      ["add_component_property", { nodeId: "1:1", name: "Show icon", type: "BOOLEAN" }],
      ["edit_component_property", { nodeId: "1:1", property: "Label", newName: "Title" }],
      ["delete_component_property", { nodeId: "1:1", property: "Title" }],
      ["set_component_description", { nodeId: "1:1", description: "A button" }],
      ["set_instance_overrides", { targetIds: ["5:6", "5:7"], sourceId: "5:5" }],
      ["expose_nested_instance", { nodeId: "5:8", exposed: false }],
      ["detach_instance", { nodeId: "5:5" }],
    ]);
  });
});

describe("audit methods in figma_write", () => {
  it("maps their positional shapes", async () => {
    const calls = await run(`
      await figma.a11yAudit();
      await figma.a11yAudit("1:1", { level: "AAA" });
      await figma.responsiveAudit("1:1", [375, 1280]);
      await figma.auditDesignSystem("1:1");
      await figma.applyDesignSystem("1:1", { dryRun: true });
    `);
    expect(calls.map((c) => [c.op, c.params])).toEqual([
      ["a11y_audit", {}],
      ["a11y_audit", { nodeId: "1:1", level: "AAA" }],
      ["responsive_audit", { nodeId: "1:1", widths: [375, 1280] }],
      ["audit_design_system", { nodeId: "1:1" }],
      ["apply_design_system", { nodeId: "1:1", dryRun: true }],
    ]);
  });

  it("apply_design_system and responsive_audit need a nodeId; the read-only audits do not", () => {
    expect(() => validateOperation("apply_design_system", {})).toThrow();
    expect(() => validateOperation("responsive_audit", { widths: [375] })).toThrow();
    expect(validateOperation("a11y_audit", { level: "aaa" }).params.level).toBe("AAA");
    expect(() => validateOperation("audit_design_system", {})).not.toThrow();
  });
});

describe("component ops at the validation choke point", () => {
  it("rejects the requests that name no component, target or source", () => {
    expect(() => validateOperation("instantiate", {})).toThrow(/componentId, key or name/);
    expect(() => validateOperation("find_component", {})).toThrow(/name \(or query\) or key/);
    expect(() => validateOperation("create_variants", { nodeId: "1:1" })).toThrow(/componentIds, or nodeId with variants/);
    expect(() => validateOperation("set_instance_overrides", { nodeId: "1:1" })).toThrow(/sourceId or overrides/);
    expect(() => validateOperation("set_instance_properties", { nodeId: "1:1" })).toThrow();
    expect(() => validateOperation("detach_instance", {})).toThrow();
  });

  it("normalizes the property type's case", () => {
    const v = validateOperation("add_component_property", { nodeId: "1:1", name: "On", type: "boolean" });
    expect(v.params.type).toBe("BOOLEAN");
  });

  it("no operation the plugin runs is still announced as a Pro feature", () => {
    expect(OPERATIONS.filter((op) => isProFeature(op))).toEqual([]);
  });
});
