import { useSyncExternalStore } from "react";

function subscribeNever(): () => void {
  return () => {};
}

/** False in the server's HTML and until the page's scripts run, then true. Input made before that is lost, so a field can wait for it. */
export function useHydrated(): boolean {
  return useSyncExternalStore(subscribeNever, () => true, () => false);
}
