import { useLayoutEffect, useState, type RefObject } from "react";
import { getMinChatWidth, PCC_REMOTE_PERFORMANCE_RAIL_WIDTH_PX } from "@/lib/layout/constants";

export interface RemotePerformancePreferences {
  hiddenProfiles: ReadonlySet<string>;
  toggleProfile: (profileId: string) => void;
}

export function useRemotePerformanceSpace(
  containerRef: RefObject<HTMLDivElement | null>,
  profileId: string | null,
  isIsland: boolean,
): boolean {
  const [hasSpace, setHasSpace] = useState(false);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || !profileId) return;
    const minimumWidth = getMinChatWidth(isIsland) + PCC_REMOTE_PERFORMANCE_RAIL_WIDTH_PX;
    const measure = () => setHasSpace(container.clientWidth >= minimumWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [containerRef, isIsland, profileId]);

  return hasSpace;
}
