/** Ops Step 3B: PDF bottom-left ↔ UI top-left crop edges, skipped-order header parsing, public messages. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { publicMessages } from "../../lib/i18n/public-messages.ts";
import { cropBoxForSubmit, parseSkippedOrdersHeader, pdfCropToUi, uiCropToPdf } from "../../lib/logistics/crop-ui.ts";
import { packingQueueSearch } from "../../lib/logistics/packing-queue-dto.ts";
import { PRESET_CROP_BOXES } from "../../lib/logistics/label-crop.ts";

const messages = JSON.parse(readFileSync(new URL("../../messages/en.json", import.meta.url), "utf8"));

describe("crop coordinate round-trip", () => {
  it("keeps Meesho / Flipkart / Amazon / custom boxes the same after UI conversion", () => {
    for (const preset of ["meesho", "flipkart", "amazon", "custom"]) {
      const box = PRESET_CROP_BOXES[preset];
      const ui = pdfCropToUi(box);
      const back = uiCropToPdf(box.pageIndex, ui);
      assert.equal(back.pageIndex, box.pageIndex);
      assert.ok(Math.abs(back.x - box.x) < 1e-6, `${preset} x`);
      assert.ok(Math.abs(back.y - box.y) < 1e-6, `${preset} y`);
      assert.ok(Math.abs(back.width - box.width) < 1e-6, `${preset} width`);
      assert.ok(Math.abs(back.height - box.height) < 1e-6, `${preset} height`);
    }
  });

  it("maps a top strip to a high PDF y and never flips the page", () => {
    const meesho = PRESET_CROP_BOXES.meesho;
    const ui = pdfCropToUi(meesho);
    assert.ok(ui.top < 0.01, "Meesho crop sits at the top of the page");
    assert.ok(ui.bottom > 0.5, "Meesho crop leaves the invoice at the bottom");
    const rebuilt = uiCropToPdf(0, { top: 0, bottom: 0.578, left: 0, right: 0 });
    assert.ok(Math.abs(rebuilt.y - 0.578) < 1e-6);
    assert.ok(Math.abs(rebuilt.height - 0.422) < 1e-6);
  });
});

describe("X-Skipped-Orders header", () => {
  it("parses UUIDs, drops junk, and keeps order", () => {
    const a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    assert.deepEqual(parseSkippedOrdersHeader(`${a}, ${b},not-an-id,${a}`), [a, b]);
    assert.deepEqual(parseSkippedOrdersHeader(null), []);
    assert.deepEqual(parseSkippedOrdersHeader(""), []);
  });
});

describe("named preset crop submit", () => {
  it("omits the default Amazon box so a two-page label can keep the whole first page", () => {
    assert.equal(cropBoxForSubmit("amazon", PRESET_CROP_BOXES.amazon), undefined);
    assert.equal(cropBoxForSubmit("meesho", PRESET_CROP_BOXES.meesho), undefined);
    assert.equal(cropBoxForSubmit("flipkart", PRESET_CROP_BOXES.flipkart), undefined);
    assert.equal(cropBoxForSubmit("meesho", PRESET_CROP_BOXES.meesho), undefined);
    assert.equal(cropBoxForSubmit("flipkart", PRESET_CROP_BOXES.flipkart), undefined);
    assert.deepEqual(cropBoxForSubmit("custom", PRESET_CROP_BOXES.custom), PRESET_CROP_BOXES.custom);
    const adjusted = { ...PRESET_CROP_BOXES.amazon, width: 0.6 };
    assert.deepEqual(cropBoxForSubmit("amazon", adjusted), adjusted);
  });
});

describe("packing queue search", () => {
  it("trims, caps length, and keeps LIKE wildcards literal", () => {
    assert.deepEqual(packingQueueSearch("  "), { q: "", like: null });
    assert.deepEqual(packingQueueSearch("SO-1"), { q: "SO-1", like: "%SO-1%" });
    assert.equal(packingQueueSearch("100%_off").like, "%100\\%\\_off%");
    assert.equal(packingQueueSearch("x".repeat(90)).q.length, 80);
  });
});

describe("public-messages", () => {
  it("keeps packing label copy out of public pages", () => {
    const open = publicMessages(messages);
    assert.equal("logistics" in open, false);
    assert.equal("alerts" in open, false);
    assert.equal(JSON.stringify(open).includes("Label ready to pack"), false);
    assert.equal(messages.logistics.labels.retryUpload, "Retry upload");
    assert.equal(messages.errors.detail.crop_out_of_bounds.includes("crop"), true);
  });
});
