import type { ComponentProps } from "react";

type SettingsSwitchProps = Omit<ComponentProps<"input">, "type" | "onChange"> & {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
};

export function SettingsSwitch({ checked, onCheckedChange, role, ...props }: SettingsSwitchProps) {
  return (
    <span className="settings-switch">
      <input
        {...props}
        type="checkbox"
        role={role}
        checked={checked}
        onChange={(event) => onCheckedChange(event.currentTarget.checked)}
        aria-checked={role === "switch" ? checked : undefined}
      />
      <span aria-hidden="true" />
    </span>
  );
}
