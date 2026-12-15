import type { Locator } from "@playwright/test";
import { expect } from "./test.ts";

// Controlled switches reflect the saved preference after the IPC response.
export async function toggleSetting(control: Locator, checked: boolean) {
  await expect(control).toBeChecked({ checked: !checked });
  await control.click();
  await expect(control).toBeChecked({ checked });
}
