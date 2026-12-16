import { isAbsolute, join } from "node:path";

export function desktopProfile(
  packagedName: string | undefined,
  appData: string,
  home: string,
  env: NodeJS.ProcessEnv,
) {
  const name =
    packagedName ??
    (env.ZPI_NPM_LAUNCH === "1" ? "ZPI" : env.ZPI_DEV_ASSISTANT === "1" ? "ZPI Assistant" : "ZPI Preview");
  const trial = !packagedName && name === "ZPI Assistant";
  const testing = env.ZPI_TEST_MODE === "1";
  // Tests have their own validated root. Never redirect a trial into a production
  // profile via an inherited ZPI_DATA_DIR.
  const override = testing ? env.ZPI_TEST_DATA_DIR : trial ? undefined : env.ZPI_DATA_DIR;
  if (override && !isAbsolute(override))
    throw new Error("storage: ZPI_DATA_DIR/ZPI_TEST_DATA_DIR must be absolute");
  const userData = override || join(appData, name);
  const isolated = testing || trial;
  const root = isolated ? userData : join(home, ".zpi");
  return {
    name,
    trial,
    userData,
    productRoot: override || root,
    home: isolated ? userData : home,
    workspace: join(root, "workspace"),
    worktree: join(root, "worktree"),
  };
}
