import type { Locator } from "@playwright/test";
import { expect } from "./test.ts";

export async function expectCenteredDialog(dialog: Locator) {
  await expect(dialog).toBeVisible();
  const margins = await dialog.evaluate((element) => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return { left, top, right: innerWidth - right, bottom: innerHeight - bottom };
  });
  expect(Math.min(...Object.values(margins))).toBeGreaterThanOrEqual(0);
  expect(Math.abs(margins.left - margins.right)).toBeLessThan(2);
  expect(Math.abs(margins.top - margins.bottom)).toBeLessThan(2);
}
