import type { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";

export type RowRenderers = NonNullable<ConstructorParameters<typeof ToolExecutionComponent>[4]>;

export class ToolRegistry {
  constructor(_cwd: string) {
    throw new Error("not implemented");
  }

  renderersFor(_toolName: string): RowRenderers | undefined {
    throw new Error("not implemented");
  }
}
