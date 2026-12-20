import {
  NativeDeployment,
  NativePlatform,
  nativeApplication,
} from "../../../packages/contracts/src/native-notices";

export type Workspace = Readonly<{
  origin: string;
  platform: NativePlatform;
  environment: NativeDeployment;
  appId: (typeof nativeApplication)[NativeDeployment];
}>;
type Startup = { screen: "configuration" } | { screen: "signed-out"; workspace: Workspace };
const unconfigured = { screen: "configuration" } as const;

export function startMobile(os: string, variant: string, origin: string | undefined, appId: string): Startup {
  const platform = NativePlatform.safeParse(os);
  const environment = NativeDeployment.safeParse(variant);
  if (!platform.success || !environment.success || !origin || origin.length > 512) return unconfigured;
  const expected = nativeApplication[environment.data];
  if (appId !== expected) return unconfigured;
  try {
    const target = new URL(origin);
    if (target.protocol !== "https:" || origin !== target.origin || target.username || target.password)
      return unconfigured;
    if (environment.data === "sandbox") {
      if (origin !== "https://127.0.0.1:6978") return unconfigured;
    } else if (
      /^(?:127\.|0\.|localhost\.?$|\[(?:::1|::|::ffff:7f[0-9a-f]{2}:[0-9a-f]+)\]$)/iu.test(target.hostname)
    )
      return unconfigured;
    return {
      screen: "signed-out",
      workspace: Object.freeze({
        origin,
        platform: platform.data,
        environment: environment.data,
        appId: expected,
      }),
    };
  } catch {
    return unconfigured;
  }
}
