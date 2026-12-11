import { createProviderRegistry, noDeliveryRecovery, TutorProvider } from "./provider";

const fakeProvider = (): TutorProvider => ({
  recover: noDeliveryRecovery,
  processTurn: async () => ({ reply: null, state: {} }),
});

describe("createProviderRegistry", () => {
  it("builds a provider once, on first use, and only the one asked for", () => {
    const built: string[] = [];
    const a = fakeProvider();
    const registry = createProviderRegistry({
      a: () => { built.push("a"); return a; },
      b: () => { built.push("b"); return fakeProvider(); },
    });
    expect(built).toEqual([]);
    expect(registry.get("a")).toBe(a);
    expect(registry.get("a")).toBe(a);
    expect(built).toEqual(["a"]);
  });

  it("returns null for an unregistered id, including an inherited property name", () => {
    const registry = createProviderRegistry({ a: () => fakeProvider() });
    expect(registry.get("missing")).toBeNull();
    expect(registry.get("toString")).toBeNull();
  });
});
