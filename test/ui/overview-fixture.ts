import { layoutOverview, type RenderOptions, type SwarmSnapshot } from "../../src/ui/overview.ts";

/** The overview's lines alone, as the tests read them. */
export const renderOverview = (
  snapshot: SwarmSnapshot,
  options: RenderOptions = { hyperlinks: false },
): string[] => layoutOverview(snapshot, options).lines;
