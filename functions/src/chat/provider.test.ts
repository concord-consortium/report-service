import { createProviderRegistry, noDeliveryRecovery, TutorProvider } from "./provider";

const fakeProvider = (id: string): TutorProvider => ({
  id,
  recover: noDeliveryRecovery,
  processTurn: async () => ({ reply: null, state: {} }),
});

describe("createProviderRegistry", () => {
  it("builds a provider once, on first use, and only the one asked for", () => {
    const built: string[] = [];
    const registry = createProviderRegistry({
      a: () => { built.push("a"); return fakeProvider("a"); },
      b: () => { built.push("b"); return fakeProvider("b"); },
    });
    expect(built).toEqual([]);
    const first = registry.get("a");
    expect(registry.get("a")).toBe(first);
    expect(first?.id).toBe("a");
    expect(built).toEqual(["a"]);
  });

  it("returns null for an unregistered id, including an inherited property name", () => {
    const registry = createProviderRegistry({ a: () => fakeProvider("a") });
    expect(registry.get("missing")).toBeNull();
    expect(registry.get("toString")).toBeNull();
  });
});
