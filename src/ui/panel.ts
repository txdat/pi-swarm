export class SwarmPanel {
  constructor(_source: unknown, _options: unknown) {
    throw new Error("not implemented");
  }

  async refresh(): Promise<void> {
    throw new Error("not implemented");
  }

  render(_width: number): readonly string[] {
    throw new Error("not implemented");
  }

  selectMember(_name: string): void {
    throw new Error("not implemented");
  }

  handleInput(_data: string): void {
    throw new Error("not implemented");
  }

  dispose(): void {
    throw new Error("not implemented");
  }
}
