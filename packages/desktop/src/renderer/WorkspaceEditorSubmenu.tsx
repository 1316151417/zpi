import * as Menu from "@radix-ui/react-dropdown-menu";
import { AppWindow, Check, ChevronRight } from "lucide-react";
import { usePreferredEditor } from "./editor-preference.ts";
import { logRendererError } from "./error-log.ts";
import { unwrap } from "./unwrap.ts";

export function WorkspaceEditorSubmenu({ sessionId }: { sessionId: string }) {
  const { editors, editor, select } = usePreferredEditor();
  const apps = editors.filter((app) => app.id !== "finder");
  return (
    <Menu.Sub>
      <Menu.SubTrigger className="menu-item" disabled={!apps.length}>
        <AppWindow size={16} />
        用其他应用打开
        <ChevronRight size={14} className="ml-auto" />
      </Menu.SubTrigger>
      <Menu.Portal>
        <Menu.SubContent className="parity-menu" data-shortcut-owner="task-menu" collisionPadding={8} loop>
          <Menu.RadioGroup
            className="parity-menu-group"
            value={editor?.id}
            onValueChange={(id) => {
              select(id);
              void window.zpi
                .openInEditor(sessionId, ".", id)
                .then(unwrap)
                .catch((error) => logRendererError("open-in-editor", error));
            }}
          >
            {apps.map((app) => (
              <Menu.RadioItem key={app.id} value={app.id} className="parity-menu-radio">
                <img src={app.iconDataUrl} width={16} height={16} alt="" />
                {app.name}
                <Menu.ItemIndicator className="parity-menu-indicator">
                  <Check size={16} />
                </Menu.ItemIndicator>
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </Menu.SubContent>
      </Menu.Portal>
    </Menu.Sub>
  );
}
