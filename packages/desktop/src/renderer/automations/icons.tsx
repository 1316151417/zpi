// Adapted from ZCode 82a618d4 (Apache-2.0) for ZPI desktop.

import { ChevronDown, Trash2 } from "lucide-react";
export function AutomationChevronDownIcon({ size = 12 }: { size?: 12 | 14 }) {
  return (
    <span className="flex size-5 shrink-0 items-center justify-center" aria-hidden="true">
      <ChevronDown size={size} strokeWidth={2} className={size === 14 ? "size-3.5" : "size-3"} />
    </span>
  );
}

export function AutomationTrashIcon() {
  return (
    <span className="flex size-5 shrink-0 items-center justify-center" aria-hidden="true">
      <Trash2 className="size-4" size={16} strokeWidth={2} />
    </span>
  );
}
