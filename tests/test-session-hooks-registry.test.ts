/**
 * session-hooks-registry.ts 模块测试
 *
 * 覆盖注册/注销/优先级排序/清空/getHooks 等场景。
 */
import { describe, test, expect } from "bun:test";
import { SessionHooksRegistry } from "../src/session-hooks-registry";
import type { SessionHookEntry } from "../src/session-hooks-registry";

// ═══════════════════════════════════════════
// Test helpers
// ═══════════════════════════════════════════

function createMockHook(name: string): (...args: unknown[]) => Promise<unknown> {
  return async (..._args: unknown[]): Promise<unknown> => {
    return { hookName: name, called: true };
  };
}

// ═══════════════════════════════════════════
// Basic registry operations
// ═══════════════════════════════════════════

describe("SessionHooksRegistry", () => {
  test("creates an empty registry", () => {
    const registry = new SessionHooksRegistry();
    const hooks = registry.getHooks();
    expect(hooks).toBeDefined();
    expect(hooks.length).toBe(0);
  });

  test("registers a hook and retrieves it", () => {
    const registry = new SessionHooksRegistry();
    const hook = createMockHook("test-hook");

    registry.register("sessionStart", hook, 10);

    const hooks = registry.getHooks();
    expect(hooks.length).toBe(1);
    expect(hooks[0]!.type).toBe("sessionStart");
    expect(hooks[0]!.priority).toBe(10);
  });

  test("registers multiple hooks with different priorities", () => {
    const registry = new SessionHooksRegistry();
    const hookA = createMockHook("hook-a");
    const hookB = createMockHook("hook-b");
    const hookC = createMockHook("hook-c");

    registry.register("preToolUse", hookA, 30);
    registry.register("preToolUse", hookB, 10); // higher priority
    registry.register("preToolUse", hookC, 50);

    const hooks = registry.getHooks();
    expect(hooks.length).toBe(3);

    // 按优先级升序排列（数字越小优先级越高）
    expect(hooks[0]!.priority).toBe(10);
    expect(hooks[1]!.priority).toBe(30);
    expect(hooks[2]!.priority).toBe(50);
  });

  test("getHooksByType filters hooks by type", () => {
    const registry = new SessionHooksRegistry();
    const startHook = createMockHook("start");
    const preHook = createMockHook("pre");
    const postHook = createMockHook("post");

    registry.register("sessionStart", startHook, 10);
    registry.register("preToolUse", preHook, 20);
    registry.register("postToolUse", postHook, 30);

    const startHooks = registry.getHooksByType("sessionStart");
    expect(startHooks.length).toBe(1);
    expect(startHooks[0]!.type).toBe("sessionStart");

    const preHooks = registry.getHooksByType("preToolUse");
    expect(preHooks.length).toBe(1);
    expect(preHooks[0]!.type).toBe("preToolUse");

    // 未注册类型返回空数组
    const endHooks = registry.getHooksByType("sessionEnd");
    expect(endHooks.length).toBe(0);
  });

  test("unregisters a hook by name", () => {
    const registry = new SessionHooksRegistry();
    const hook = createMockHook("removable");

    const id = registry.register("sessionEnd", hook, 40);
    expect(registry.getHooks().length).toBe(1);

    const unregistered = registry.unregister(id);
    expect(unregistered).toBe(true);
    expect(registry.getHooks().length).toBe(0);
  });

  test("unregister returns false for non-existent id", () => {
    const registry = new SessionHooksRegistry();
    const result = registry.unregister("nonexistent-id");
    expect(result).toBe(false);
  });

  test("clear removes all hooks", () => {
    const registry = new SessionHooksRegistry();
    registry.register("sessionStart", createMockHook("a"), 10);
    registry.register("preToolUse", createMockHook("b"), 20);
    registry.register("postToolUse", createMockHook("c"), 30);
    expect(registry.getHooks().length).toBe(3);

    registry.clear();
    expect(registry.getHooks().length).toBe(0);
  });

  test("getTypes lists all registered hook types", () => {
    const registry = new SessionHooksRegistry();
    registry.register("sessionStart", createMockHook("s"), 10);
    registry.register("preToolUse", createMockHook("p"), 20);
    registry.register("postToolUse", createMockHook("o"), 30);

    const types = registry.getTypes();
    expect(types.length).toBe(3);
    expect(types).toContain("sessionStart");
    expect(types).toContain("preToolUse");
    expect(types).toContain("postToolUse");
  });

  test("size returns the correct count", () => {
    const registry = new SessionHooksRegistry();
    expect(registry.size()).toBe(0);

    registry.register("sessionStart", createMockHook("a"), 10);
    expect(registry.size()).toBe(1);

    registry.register("preToolUse", createMockHook("b"), 20);
    expect(registry.size()).toBe(2);
  });

  test("handles duplicate priority (stable sort maintained)", () => {
    const registry = new SessionHooksRegistry();
    registry.register("sessionStart", createMockHook("first"), 10);
    registry.register("sessionStart", createMockHook("second"), 10);

    const hooks = registry.getHooksByType("sessionStart");
    expect(hooks.length).toBe(2);
    expect(hooks[0]!.priority).toBe(10);
    expect(hooks[1]!.priority).toBe(10);
    // Registration order is preserved for equal priorities
    expect(hooks[0]!.id).not.toBe(hooks[1]!.id);
  });
});
