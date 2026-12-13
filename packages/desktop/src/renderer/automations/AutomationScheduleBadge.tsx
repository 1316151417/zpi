// Adapted from ZCode 82a618d4 (Apache-2.0) for ZPI desktop.
import { Clock } from "lucide-react";
import { useRef, useState } from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./controls.tsx";
import { cn } from "./utils.ts";

export function AutomationScheduleBadge({
  dimmed = false,
  text,
  onEdit,
}: {
  dimmed?: boolean;
  text: string;
  onEdit: () => void;
}) {
  const textRef = useRef<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <TooltipProvider>
      <Tooltip
        open={open}
        onOpenChange={(show) => {
          const label = textRef.current;
          setOpen(!!(show && label && label.scrollWidth > label.clientWidth));
        }}
      >
        <TooltipTrigger asChild>
          <button
            type="button"
            tabIndex={-1}
            onClick={onEdit}
            className={cn(
              "relative inline-flex w-fit min-w-0 max-w-full items-center gap-0.5 overflow-hidden rounded-lg bg-success/10 py-0.5 pl-1 pr-2 font-normal text-success",
              dimmed && "opacity-40",
            )}
          >
            <span className="flex size-5 shrink-0 items-center justify-center">
              <Clock className="size-4" strokeWidth={dimmed ? 2 : 1.33} aria-hidden="true" />
            </span>
            <span
              ref={textRef}
              data-testid="automation-schedule-text"
              className="min-w-0 truncate whitespace-nowrap"
            >
              {text}
            </span>
          </button>
        </TooltipTrigger>

        <TooltipContent side="top" sideOffset={6}>
          {text}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
