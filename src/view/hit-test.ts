// The text position at a point on the page (engine protocol §14.4): query.hit, which the engine answers from its own layout, because
// hit-testing belongs to the engine (§7) wherever an answer can wait. The point is converted into the view's coordinates as input.pointer's
// are (pointerToView in src/view/tiles.ts).
//
// Nothing in v1's web shell asks for it yet: a pointer press goes to the engine as input.pointer, which places the caret itself. Its first
// callers come with WEB-101 (dropping at a point) and WEB-102 (the mirror under a finger), and their browser tests with them; until then
// tests/unit/hit-test.test.ts runs this function against the pinned engine.

import type { EngineClient } from "../engine/client.ts";
import type { Hit } from "../engine/protocol.ts";
import { pointerToView, type ViewTransform } from "./tiles.ts";

/**
 * What lies at a point given in CSS pixels from the scroller's top-left corner, as a pointer event's position relative to it: the node,
 * the caret position nearest to the point and the character under it, or null where the point is on no page (§14.4). The reply has
 * passed the client's checks (src/engine/checks.ts); the promise rejects as any request's does (src/engine/client.ts).
 */
export async function hitTest(
  client: Pick<EngineClient, "request">,
  docId: number,
  transform: ViewTransform,
  x: number,
  y: number,
): Promise<Hit | null> {
  const point = pointerToView(transform, x, y);
  const reply = await client.request("query.hit", { doc_id: docId, x: point.x, y: point.y });
  return reply.hit;
}
