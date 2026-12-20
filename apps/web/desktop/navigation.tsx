import { type ComponentType, createContext, lazy, type ReactNode, Suspense, useContext } from "react";
import type { LocalRoute } from "./router";

/** The offline login entry needs only replace. Installed pages use the full navigation adapter. */
export type LoginRouter = { replace(path: string, options?: { scroll?: boolean }): void };
interface ClientRouter extends LoginRouter {
  push(path: string, options?: { scroll?: boolean }): void;
  back(): void;
  forward(): void;
  refresh(): void;
  prefetch(path: string): void;
}
const Navigation = createContext<{ router: ClientRouter; route?: LocalRoute } | null>(null);
const empty = new URLSearchParams();
export function DesktopNavigation({
  router,
  route,
  children,
}: {
  router: LoginRouter | ClientRouter;
  route?: LocalRoute;
  children: ReactNode;
}) {
  const unavailable = () => {
    throw new Error("No installed navigation");
  };
  const value: ClientRouter =
    "push" in router
      ? router
      : {
          ...router,
          push: unavailable,
          back: unavailable,
          forward: unavailable,
          refresh: unavailable,
          prefetch: unavailable,
        };
  return <Navigation.Provider value={{ router: value, route }}>{children}</Navigation.Provider>;
}
function useNavigation() {
  const value = useContext(Navigation);
  if (!value) throw new Error("Missing workspace router");
  return value;
}
export const useRouter = () => useNavigation().router;
export const usePathname = () => useNavigation().route?.pathname ?? "/login";
export const useSearchParams = () => useNavigation().route?.search ?? empty;
export const useParams = () => useNavigation().route?.params ?? {};
export default function dynamic<P extends object>(
  load: () => Promise<ComponentType<P> | { default: ComponentType<P> }>,
  options?: { loading?: ComponentType },
) {
  const Client = lazy(async () => {
    const item = await load();
    return "default" in item ? item : { default: item };
  });
  const Loading = options?.loading;
  return function LocalClient(props: P) {
    return (
      <Suspense fallback={Loading ? <Loading /> : null}>
        <Client {...props} />
      </Suspense>
    );
  };
}
