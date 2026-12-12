import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import type RFB from "@novnc/novnc";
import { reportError } from "@/lib/analytics/analytics";

export interface RemoteDesktopCanvasHandle {
  sendCtrlAltDel: () => void;
  syncClipboardToRemote: (text: string) => void;
  focus: () => void;
}

export interface VncCanvasProps {
  wsUrl: string;
  password?: string;
  scaleViewport: boolean;
  onConnected: () => void;
  onDisconnected: (reason: string) => void;
  onCredentialsRequired: (submit: (password: string) => void) => void;
  onDesktopName?: (name: string) => void;
}

export const VncCanvas = forwardRef<RemoteDesktopCanvasHandle, VncCanvasProps>(
  function VncCanvas(
    {
      wsUrl,
      password,
      scaleViewport,
      onConnected,
      onDisconnected,
      onCredentialsRequired,
      onDesktopName,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const rfbRef = useRef<RFB | null>(null);
    const [loadingModule, setLoadingModule] = useState(true);

    const callbacksRef = useRef({
      onConnected,
      onDisconnected,
      onCredentialsRequired,
      onDesktopName,
    });
    callbacksRef.current = {
      onConnected,
      onDisconnected,
      onCredentialsRequired,
      onDesktopName,
    };

    useImperativeHandle(
      ref,
      () => ({
        sendCtrlAltDel: () => {
          rfbRef.current?.sendCtrlAltDel();
        },
        syncClipboardToRemote: (text: string) => {
          rfbRef.current?.clipboardPasteFrom(text);
        },
        focus: () => {
          rfbRef.current?.focus();
        },
      }),
      [],
    );

    useEffect(() => {
      const rfb = rfbRef.current;
      if (rfb) {
        rfb.scaleViewport = scaleViewport;
      }
    }, [scaleViewport]);

    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      let disposed = false;
      let rfbInstance: RFB | null = null;
      setLoadingModule(true);

      const handleConnect = () => {
        if (disposed) return;
        callbacksRef.current.onConnected();
      };

      const handleDisconnect = (event: CustomEvent<{ clean: boolean }>) => {
        if (disposed) return;
        const clean = Boolean(event.detail?.clean);
        callbacksRef.current.onDisconnected(clean ? "closed" : "connection_lost");
      };

      const handleCredentialsRequired = () => {
        if (disposed) return;
        callbacksRef.current.onCredentialsRequired((value) => {
          if (!disposed) rfbInstance?.sendCredentials({ password: value });
        });
      };

      const handleSecurityFailure = (event: CustomEvent<{ status: number; reason?: string }>) => {
        if (disposed) return;
        callbacksRef.current.onDisconnected(event.detail?.reason || "auth_failed");
      };

      const handleClipboard = (event: CustomEvent<{ text: string }>) => {
        if (disposed || !event.detail?.text) return;
        void navigator.clipboard?.writeText(event.detail.text).catch(() => {
          // Clipboard write may fail if window lacks focus; non-fatal.
        });
      };

      const handleDesktopName = (event: CustomEvent<{ name: string }>) => {
        if (disposed || !event.detail?.name) return;
        callbacksRef.current.onDesktopName?.(event.detail.name);
      };

      void (async () => {
        try {
          const mod = await import("@novnc/novnc");
          if (disposed || !containerRef.current) return;
          setLoadingModule(false);

          const RFBClass = mod.default;
          const rfb = new RFBClass(containerRef.current, wsUrl, {
            credentials: password !== undefined ? { password } : undefined,
            wsProtocols: ["binary"],
          });
          rfbInstance = rfb;
          rfbRef.current = rfb;

          rfb.scaleViewport = scaleViewport;
          rfb.resizeSession = false;
          rfb.clipViewport = false;
          rfb.focusOnClick = true;
          rfb.showDotCursor = true;
          rfb.background = "rgb(15, 15, 18)";

          rfb.addEventListener("connect", handleConnect);
          rfb.addEventListener("disconnect", handleDisconnect);
          rfb.addEventListener("credentialsrequired", handleCredentialsRequired);
          rfb.addEventListener("securityfailure", handleSecurityFailure);
          rfb.addEventListener("clipboard", handleClipboard);
          rfb.addEventListener("desktopname", handleDesktopName);
        } catch (err) {
          if (disposed) return;
          reportError("PCC_REMOTE_VNC_INIT_ERR", err);
          callbacksRef.current.onDisconnected("init_failed");
        }
      })();

      return () => {
        disposed = true;
        if (rfbInstance) {
          rfbInstance.removeEventListener("connect", handleConnect);
          rfbInstance.removeEventListener("disconnect", handleDisconnect);
          rfbInstance.removeEventListener("credentialsrequired", handleCredentialsRequired);
          rfbInstance.removeEventListener("securityfailure", handleSecurityFailure);
          rfbInstance.removeEventListener("clipboard", handleClipboard);
          rfbInstance.removeEventListener("desktopname", handleDesktopName);
          try {
            rfbInstance.disconnect();
          } catch {
            // RFB may already be disconnected during teardown.
          }
        }
        rfbRef.current = null;
      };
    }, [wsUrl, password]);

    return (
      <div className="relative h-full w-full overflow-hidden bg-[#0f0f12]">
        <div
          ref={containerRef}
          className="h-full w-full outline-none [&>div]:h-full [&>div]:w-full"
        />
        {loadingModule && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#0f0f12]/80 text-xs text-zinc-400">
            VNC...
          </div>
        )}
      </div>
    );
  },
);
