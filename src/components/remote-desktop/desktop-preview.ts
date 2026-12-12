import { create } from "zustand";

interface DesktopPreview {
  profileId: string;
  canvas: HTMLCanvasElement | null;
  focus: () => void;
}

// Only hold references to mounted panels. Two chats on the same host can
// control different desktops, so a profile alone cannot identify the source.
const usePanels = create<ReadonlyMap<string, DesktopPreview>>(() => new Map());

export function registerDesktopPanel(chatId: string, panel: DesktopPreview) {
  usePanels.setState((panels) => new Map(panels).set(chatId, panel), true);
  return () => {
    usePanels.setState((panels) => {
      if (panels.get(chatId) !== panel) return panels;
      const next = new Map(panels);
      next.delete(chatId);
      return next;
    }, true);
  };
}

export function useDesktopPreview(chatId: string, profileId: string) {
  return usePanels((panels) => {
    const panel = panels.get(chatId);
    return panel?.profileId === profileId ? panel : undefined;
  });
}
