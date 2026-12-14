// Tests run src/ under plain Node, so the host Pi's module aliases are absent.
// The SDK copies live in devtools/node_modules, off the walk-up path from dist/
// (so at runtime the host's aliased modules win); resolve them from there here.
import { registerHooks } from "node:module";

const anchor = new URL("../devtools/package.json", import.meta.url).href;
const sdk = /^(?:@earendil-works\/|typebox(?:\/|$))/;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (sdk.test(specifier)) return nextResolve(specifier, { ...context, parentURL: anchor });
    return nextResolve(specifier, context);
  },
});
