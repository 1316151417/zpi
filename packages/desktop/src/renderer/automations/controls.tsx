// ZCode's automation controls with the desktop's Radix primitives.
import * as Modal from "@radix-ui/react-dialog";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Pop from "@radix-ui/react-popover";
import * as Choice from "@radix-ui/react-select";
import * as Hint from "@radix-ui/react-tooltip";
import { Check, ChevronDown, LoaderCircle } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "./utils.ts";

const panel =
  "automation-ui z-50 rounded-xl border border-card-border bg-popover p-1.5 text-ui-base text-foreground shadow-lg outline-none";
const item =
  "relative flex cursor-pointer select-none items-center gap-2 rounded-lg px-2 py-1.5 text-ui-base leading-5 outline-none data-[highlighted]:bg-menu-hover data-[disabled]:pointer-events-none data-[disabled]:opacity-50";
export const Spinner = ({ className }: { className: string }) => (
  <LoaderCircle className={cn("animate-spin", className)} />
);
export const DropdownMenu = Menu.Root,
  DropdownMenuTrigger = Menu.Trigger;
export function DropdownMenuContent({ className, ...props }: ComponentProps<typeof Menu.Content>) {
  return (
    <Menu.Portal>
      <Menu.Content
        collisionPadding={8}
        className={cn(
          panel,
          "min-w-32 max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto",
          className,
        )}
        {...props}
      />
    </Menu.Portal>
  );
}
export function DropdownMenuItem({
  className,
  variant,
  ...props
}: ComponentProps<typeof Menu.Item> & { variant?: "destructive" }) {
  return (
    <Menu.Item className={cn(item, variant === "destructive" && "text-destructive", className)} {...props} />
  );
}
export function DropdownMenuSeparator() {
  return <Menu.Separator className="my-1 h-px bg-border" />;
}
export const Select = Choice.Root,
  SelectValue = Choice.Value;
export function SelectTrigger({
  className,
  children,
  indicator,
  variant,
  ...props
}: ComponentProps<typeof Choice.Trigger> & { indicator?: ReactNode; variant?: "ghost" }) {
  return (
    <Choice.Trigger
      {...props}
      className={cn(
        "inline-flex shrink-0 items-center justify-between gap-0.5 outline-none",
        variant === "ghost" ? "pr-0.5" : "border border-input-border bg-input",
        className,
      )}
    >
      {children}
      <Choice.Icon asChild>{indicator ?? <ChevronDown size={12} />}</Choice.Icon>
    </Choice.Trigger>
  );
}
export function SelectContent({ className, children, ...props }: ComponentProps<typeof Choice.Content>) {
  return (
    <Choice.Portal>
      <Choice.Content
        position="popper"
        sideOffset={4}
        collisionPadding={8}
        {...props}
        className={cn(panel, "min-w-24 max-h-72", className)}
        style={{ maxHeight: "min(18rem,var(--radix-select-content-available-height))" }}
      >
        <Choice.Viewport data-position="popper">{children}</Choice.Viewport>
      </Choice.Content>
    </Choice.Portal>
  );
}
export function SelectItem({ className, children, ...props }: ComponentProps<typeof Choice.Item>) {
  return (
    <Choice.Item {...props} className={cn(item, "pr-8 data-[state=checked]:font-medium", className)}>
      <Choice.ItemText>{children}</Choice.ItemText>
      <Choice.ItemIndicator className="absolute right-2">
        <Check size={14} />
      </Choice.ItemIndicator>
    </Choice.Item>
  );
}
export const Popover = Pop.Root,
  PopoverTrigger = Pop.Trigger;
export function PopoverContent({ className, ...props }: ComponentProps<typeof Pop.Content>) {
  return (
    <Pop.Portal>
      <Pop.Content collisionPadding={8} {...props} className={cn(panel, className)} />
    </Pop.Portal>
  );
}
export const Tooltip = Hint.Root,
  TooltipTrigger = Hint.Trigger,
  TooltipProvider = Hint.Provider;
export function TooltipContent({ className, ...props }: ComponentProps<typeof Hint.Content>) {
  return (
    <Hint.Portal>
      <Hint.Content
        {...props}
        className={cn(panel, "max-w-96 break-words px-3 py-2 text-ui-sm", className)}
      />
    </Hint.Portal>
  );
}
export const Dialog = Modal.Root,
  DialogTitle = Modal.Title,
  DialogClose = Modal.Close,
  DialogDescription = Modal.Description;
export function DialogContent({ className, ...props }: ComponentProps<typeof Modal.Content>) {
  return (
    <Modal.Portal>
      <Modal.Overlay className="fixed inset-0 z-40 bg-black/30" />
      <Modal.Content
        className={cn(
          panel,
          "fixed left-1/2 top-1/2 z-40 grid max-h-[90vh] w-[420px] max-w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 gap-4 overflow-y-auto rounded-2xl p-5",
          className,
        )}
        {...props}
      />
    </Modal.Portal>
  );
}
export function DialogHeader(props: ComponentProps<"div">) {
  return <div {...props} />;
}
export function DialogFooter({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("flex justify-end gap-2", className)} {...props} />;
}
export function ScrollArea({ className, ...props }: ComponentProps<"div">) {
  return (
    <div className={cn("overflow-y-auto overscroll-contain [scrollbar-width:none]", className)} {...props} />
  );
}
export function Input({ className, ...props }: ComponentProps<"input">) {
  return (
    <input
      className={cn(
        "w-full min-w-0 border border-input-border bg-input text-ui-base text-foreground outline-none placeholder:text-foreground-subtlest hover:border-input-border-hover focus:border-input-border-focused aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20",
        className,
      )}
      {...props}
    />
  );
}
export function Button({
  className,
  variant = "default",
  size,
  ...props
}: ComponentProps<"button"> & {
  variant?: "default" | "ghost" | "outline" | "destructive";
  size?: "default" | "lg" | "icon-sm" | "icon-md";
}) {
  return (
    <button
      type="button"
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg text-ui-base font-medium transition-colors disabled:pointer-events-none disabled:opacity-50",
        size === "icon-sm"
          ? "size-6"
          : size === "icon-md"
            ? "size-7"
            : size === "lg"
              ? "h-[30px] px-2.5"
              : "h-7 px-2.5",
        variant === "default"
          ? "bg-primary text-primary-foreground hover:bg-primary/85"
          : variant === "destructive"
            ? "bg-destructive text-white hover:bg-destructive/85"
            : variant === "outline"
              ? "border border-border hover:bg-hover"
              : "hover:bg-hover",
        className,
      )}
      {...props}
    />
  );
}
