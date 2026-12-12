import { useLayoutEffect, useRef } from "react";
import { ArrowUpRight, Monitor } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useDesktopPreview } from "./desktop-preview";

function DesktopThumbnail({ source }: { source: HTMLCanvasElement }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const target = ref.current;
    const ctx = target?.getContext("2d");
    if (!target || !ctx) return;
    const paint = () => {
      if (document.hidden || !source.isConnected || !source.width || !source.height) return;
      const scale = Math.min(target.width / source.width, target.height / source.height);
      const width = source.width * scale;
      const height = source.height * scale;
      ctx.clearRect(0, 0, target.width, target.height);
      ctx.drawImage(source, (target.width - width) / 2, (target.height - height) / 2, width, height);
    };
    paint();
    const timer = window.setInterval(paint, 1_000);
    return () => window.clearInterval(timer);
  }, [source]);

  return <canvas ref={ref} width={192} height={108} className="size-full bg-black" />;
}

function DesktopIllustration() {
  return (
    <svg viewBox="0 0 96 54" className="size-full bg-linear-to-b from-sky-200 via-orange-100 to-orange-300">
      <circle cx="67" cy="21" r="7" fill="#fffbeb" />
      <path d="M0 35 22 18 41 32 53 25 74 37 96 17V54H0Z" fill="#839bb0" />
      <path d="M0 29Q23 31 44 44Q78 25 96 27V54H0Z" fill="#456478" />
      <path d="M0 37Q27 34 63 48L96 36V54H0Z" fill="#253f56" />
      <rect x="12" y="9" width="37" height="25" rx="3" fill="#1c2c40" fillOpacity=".90" />
      <path d="M12 15H49" stroke="white" strokeOpacity=".25" />
      <circle cx="16" cy="12" r="1" fill="#f9ac89" />
      <circle cx="20" cy="12" r="1" fill="#fddd96" />
      <circle cx="24" cy="12" r="1" fill="#91d7ba" />
      <path d="m17 19 3 2.5-3 2.5m5 0h5" fill="none" stroke="white" strokeWidth="1.5" />
      <path d="m58 30 2 11 2.5-4 5-1Z" fill="white" stroke="#253f56" strokeLinejoin="round" />
    </svg>
  );
}

export function RemoteDesktopCard({ chatId, profileId, onOpen }: {
  chatId: string;
  profileId: string;
  onOpen: () => void;
}) {
  const { t } = useTranslation("tools", { keyPrefix: "remoteDesktop" });
  const panel = useDesktopPreview(chatId, profileId);
  return (
    <button
      type="button"
      data-slot="pcc-remote-desktop-card"
      onClick={panel?.focus ?? onOpen}
      className="group flex w-full items-center justify-between gap-3 rounded-xl border border-border bg-popover px-3 py-2.5 text-start shadow-md transition-colors hover:border-primary/40 focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex flex-col gap-1.5">
        <span className="flex items-center gap-2 font-medium">
          <Monitor className="size-3.5 text-primary" aria-hidden="true" />
          {t("title")}
        </span>
        <span className="flex items-center gap-1 text-[11px] text-muted-foreground group-hover:text-primary">
          {t(panel ? "focusDesktop" : "openDesktop")}
          <ArrowUpRight className="size-3.5" aria-hidden="true" />
        </span>
      </span>
      <span aria-hidden="true" className="aspect-video w-24 shrink-0 overflow-hidden rounded-lg ring-1 ring-black/10 dark:ring-white/15">
        {panel?.canvas ? <DesktopThumbnail source={panel.canvas} /> : <DesktopIllustration />}
      </span>
    </button>
  );
}
