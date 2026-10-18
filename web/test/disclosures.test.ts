/** PAR-122: disclosure state persists (≤1000 keys) and is restored. */
import { expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { Persist } from "../src/state/persist";
import { isExpanded, loadDisclosures, toggleExpanded } from "../src/ui/chat/expansion";

test("toggles persist under ui/disclosures and survive a reload", async () => {
  const bridge = new FakeBridge();
  await bridge.start();
  bridge.storage.set("ui/disclosures", JSON.stringify(["c1\u0000a:1/2"]));
  const persist = new Persist(bridge);
  await loadDisclosures(persist);
  expect(isExpanded("c1", "a:1/2", false)).toBe(true);
  toggleExpanded("c1", "a:5/0");
  for (let i = 0; i < 1100; i++) toggleExpanded("c2", `k${i}`);
  await persist.flush();
  const saved = JSON.parse(bridge.storage.get("ui/disclosures")!) as string[];
  expect(saved.length).toBe(1000);
  expect(saved.at(-1)).toBe("c2\u0000k1099");
  // The oldest toggles were evicted (and closed) to stay bounded.
  expect(isExpanded("c1", "a:1/2", false)).toBe(false);
  expect(isExpanded("c2", "k1099", false)).toBe(true);
});
