/** Ops Step 7: desktop density tokens stay mouse-only and never shrink print or touch defaults. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const css = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8");
const tw = readFileSync(new URL("../../tailwind.config.ts", import.meta.url), "utf8");

describe("density tokens", () => {
  it("keeps touch-safe defaults on :root", () => {
    assert.match(css, /--control-h:\s*2\.75rem/);
    assert.match(css, /--text-body:\s*0\.875rem/);
    assert.match(css, /--text-input:\s*1rem/);
    assert.match(css, /--text-page-title:\s*1\.25rem/);
    assert.match(css, /--text-kpi:\s*1\.5rem/);
    assert.match(css, /--topbar-h:\s*3\.5rem/);
  });

  it("compacts only a wide mouse screen and never remaps spacing 11", () => {
    assert.match(css, /@media screen and \(hover: hover\) and \(pointer: fine\) and \(min-width: 1024px\)/);
    assert.match(css, /--control-h:\s*2\.125rem/);
    assert.match(css, /--text-body:\s*0\.8125rem/);
    assert.match(css, /--text-input:\s*0\.8125rem/);
    assert.match(css, /--text-page-title:\s*1\.125rem/);
    assert.match(css, /--text-kpi:\s*1\.25rem/);
    assert.match(css, /--topbar-h:\s*3rem/);
    assert.doesNotMatch(css, /--spacing-11/);
    assert.doesNotMatch(css, /\.size-11\s*\{/);
    assert.doesNotMatch(tw, /(?:^|\n)\s*11:\s*/);
    assert.match(tw, /control:\s*"var\(--control-h\)"/);
  });

  it("resets POS and packing to the touch scale and leaves text-xs alone", () => {
    assert.match(css, /\[data-density="touch"\]/);
    assert.match(css, /\[data-density="touch"\][\s\S]*--control-h:\s*2\.75rem/);
    assert.match(css, /\[data-density="touch"\][\s\S]*--text-input:\s*1rem/);
    assert.match(css, /--table-row-h:\s*2\.75rem/);
    assert.match(css, /--table-row-h:\s*2\.4375rem/);
    assert.doesNotMatch(css, /\.text-xs\s*\{/);
    const packing = readFileSync(new URL("../../components/logistics/packing-station.tsx", import.meta.url), "utf8");
    assert.match(packing, /DialogContent data-density="touch"/);
    const select = readFileSync(new URL("../../components/ui/select.tsx", import.meta.url), "utf8");
    assert.match(select, /text-field/);
    assert.doesNotMatch(select, /text-input/);
  });

  it("keeps custom font-size keys from colliding with color names", () => {
    assert.match(tw, /field:\s*\["var\(--text-input\)"/);
    assert.doesNotMatch(tw, /fontSize:\s*\{[^}]*\binput:/);
    assert.match(css, /color-scheme:\s*light/);
    assert.match(css, /\.dark\s*\{[^}]*color-scheme:\s*dark/);
    const utils = readFileSync(new URL("../../lib/utils.ts", import.meta.url), "utf8");
    assert.match(utils, /"font-size":\s*\["text-body", "text-field", "text-page-title", "text-kpi"\]/);
  });
});
