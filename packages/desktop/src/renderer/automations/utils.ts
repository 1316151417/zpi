// Adapted from ZCode 82a618d4 (Apache-2.0) for ZPI desktop.
import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

const mergeUiClasses = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": ["text-ui-xl", "text-ui-base", "text-ui-sm"],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return mergeUiClasses(clsx(inputs));
}
