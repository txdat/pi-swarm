/** The host theme tokens the compact renderers paint with. */
export type Token = "accent" | "muted" | "dim" | "success" | "warning" | "error" | "text";

/**
 * The two theme calls a renderer makes. The host `Theme` satisfies this structurally, and `PLAIN`
 * keeps a test or a headless draw byte-identical to the unstyled output.
 */
export interface Paint {
  fg(token: Token, text: string): string;
  bold(text: string): string;
}

export const PLAIN: Paint = {
  fg: (_token: string, text: string) => text,
  bold: (text: string) => text,
};
