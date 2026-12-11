import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import type * as IronRdpModule from "ironrdp-wasm";
import { reportError } from "@/lib/analytics/analytics";
import type { RemoteDesktopCanvasHandle } from "./VncCanvas";
import {
  domButtonToIronRdp,
  lookupRdpScancode,
  SCANCODE_ALT_LEFT,
  SCANCODE_CTRL_LEFT,
  SCANCODE_DELETE,
} from "./rdp-scancodes";

export interface RdpCredentials {
  username: string;
  password: string;
  domain?: string;
}

export interface RdpCanvasProps {
  wsUrl: string;
  proxyToken: string;
  destination: string;
  credentials: RdpCredentials;
  width: number;
  height: number;
  scaleViewport: boolean;
  onConnected: () => void;
  onDisconnected: (reason: string, errorCode?: string) => void;
}

let ironRdpInitPromise: Promise<typeof IronRdpModule> | null = null;

async function loadIronRdp(): Promise<typeof IronRdpModule> {
  if (!ironRdpInitPromise) {
    ironRdpInitPromise = (async () => {
      const mod = await import("ironrdp-wasm");
      await mod.default();
      return mod;
    })().catch((err) => {
      ironRdpInitPromise = null;
      throw err;
    });
  }
  return ironRdpInitPromise;
}

function classifyIronError(
  err: unknown,
  mod: typeof IronRdpModule,
): { code: string; message: string } {
  if (err && typeof err === "object" && "kind" in err && typeof err.kind === "function") {
    const ironErr = err as IronRdpModule.IronError;
    const kind = ironErr.kind();
    let backtrace = "";
    try {
      backtrace = ironErr.backtrace();
    } catch {
      // Backtrace accessor may fail if WASM object was already freed.
    }
    switch (kind) {
      case mod.IronErrorKind.WrongPassword:
        return { code: "wrong_password", message: "Incorrect Windows username or password." };
      case mod.IronErrorKind.LogonFailure:
        return { code: "logon_failure", message: "Windows logon failed. Verify credentials and RDP permissions." };
      case mod.IronErrorKind.AccessDenied:
        return { code: "access_denied", message: "Remote Desktop access denied for this user." };
      case mod.IronErrorKind.ProxyConnect:
        return { code: "proxy_connect", message: "Could not connect to local RDP WebSocket bridge." };
      case mod.IronErrorKind.RDCleanPath:
        return { code: "rdcleanpath", message: backtrace || "RDP tunnel handshake failed." };
      case mod.IronErrorKind.NegotiationFailure:
        return { code: "negotiation_failure", message: "RDP security negotiation failed." };
      default:
        return { code: "rdp_error", message: backtrace || "RDP session failed." };
    }
  }
  if (err instanceof Error) {
    return { code: "rdp_error", message: err.message };
  }
  return { code: "rdp_error", message: String(err) };
}

export const RdpCanvas = forwardRef<RemoteDesktopCanvasHandle, RdpCanvasProps>(
  function RdpCanvas(
    {
      wsUrl,
      proxyToken,
      destination,
      credentials,
      width,
      height,
      scaleViewport,
      onConnected,
      onDisconnected,
    },
    ref,
  ) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const sessionRef = useRef<IronRdpModule.Session | null>(null);
    const modRef = useRef<typeof IronRdpModule | null>(null);
    const lastMouseSentAtRef = useRef<number>(0);
    const pendingMouseCoordsRef = useRef<{ x: number; y: number } | null>(null);
    const mouseThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [cursorStyle, setCursorStyle] = useState<string>("default");
    const [loadingWasm, setLoadingWasm] = useState(true);

    const callbacksRef = useRef({ onConnected, onDisconnected });
    callbacksRef.current = { onConnected, onDisconnected };

    useImperativeHandle(
      ref,
      () => ({
        sendCtrlAltDel: () => {
          const session = sessionRef.current;
          const mod = modRef.current;
          if (!session || !mod) return;
          try {
            const tx = new mod.InputTransaction();
            tx.addEvent(mod.DeviceEvent.keyPressed(SCANCODE_CTRL_LEFT));
            tx.addEvent(mod.DeviceEvent.keyPressed(SCANCODE_ALT_LEFT));
            tx.addEvent(mod.DeviceEvent.keyPressed(SCANCODE_DELETE));
            tx.addEvent(mod.DeviceEvent.keyReleased(SCANCODE_DELETE));
            tx.addEvent(mod.DeviceEvent.keyReleased(SCANCODE_ALT_LEFT));
            tx.addEvent(mod.DeviceEvent.keyReleased(SCANCODE_CTRL_LEFT));
            session.applyInputs(tx);
          } catch {
            // Session may have just closed.
          }
        },
        syncClipboardToRemote: (text: string) => {
          const session = sessionRef.current;
          const mod = modRef.current;
          if (!session || !mod || !text) return;
          try {
            const data = new mod.ClipboardData();
            data.addText("text/plain", text);
            void session.onClipboardPaste(data).catch(() => {
              // Clipboard channel may not be negotiated by the remote host.
            });
          } catch {
            // Session may have just closed.
          }
        },
        focus: () => {
          canvasRef.current?.focus();
        },
      }),
      [],
    );

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      let disposed = false;
      let activeSession: IronRdpModule.Session | null = null;
      setLoadingWasm(true);

      canvas.width = width;
      canvas.height = height;

      void (async () => {
        try {
          const mod = await loadIronRdp();
          if (disposed || !canvasRef.current) return;
          modRef.current = mod;
          setLoadingWasm(false);

          const builder = new mod.SessionBuilder();
          builder.username(credentials.username);
          builder.password(credentials.password);
          if (credentials.domain?.trim()) {
            builder.serverDomain(credentials.domain.trim());
          }
          builder.destination(destination);
          builder.proxyAddress(wsUrl);
          builder.authToken(proxyToken);
          builder.desktopSize(new mod.DesktopSize(width, height));
          builder.renderCanvas(canvasRef.current);
          builder.extension(new mod.Extension("enable_credssp", true));

          builder.setCursorStyleCallbackContext(canvasRef.current);
          builder.setCursorStyleCallback((kind: string, data?: string, hotspotX?: number, hotspotY?: number) => {
            if (disposed) return;
            if (kind === "hidden") {
              setCursorStyle("none");
            } else if (kind === "url" && data) {
              setCursorStyle(`url(${data}) ${hotspotX ?? 0} ${hotspotY ?? 0}, auto`);
            } else {
              setCursorStyle("default");
            }
          });

          builder.remoteClipboardChangedCallback((clipboardData: IronRdpModule.ClipboardData) => {
            if (disposed) return;
            try {
              for (const item of clipboardData.items()) {
                if (item.mimeType() === "text/plain") {
                  const text = item.value();
                  if (typeof text === "string" && text.length > 0) {
                    void navigator.clipboard?.writeText(text).catch(() => {
                      // Clipboard write may fail when window is unfocused.
                    });
                  }
                }
              }
            } catch {
              // Ignore clipboard decode failures from remote host.
            }
          });

          builder.forceClipboardUpdateCallback(() => {
            if (disposed || !sessionRef.current) return;
            void navigator.clipboard
              ?.readText()
              .then((text) => {
                if (!text || disposed || !sessionRef.current) return;
                const data = new mod.ClipboardData();
                data.addText("text/plain", text);
                void sessionRef.current.onClipboardPaste(data).catch(() => {
                  // Remote clipboard sync failure is non-fatal.
                });
              })
              .catch(() => {
                // Local clipboard read permission may be denied.
              });
          });

          const session = await builder.connect();
          if (disposed) {
            try {
              session.shutdown();
            } catch {
              // Session teardown after unmount.
            }
            return;
          }

          activeSession = session;
          sessionRef.current = session;
          callbacksRef.current.onConnected();
          canvasRef.current?.focus();

          const termination = await session.run();
          if (disposed) return;
          const reason = termination?.reason?.() || "Session ended";
          callbacksRef.current.onDisconnected(reason, "closed");
        } catch (err) {
          if (disposed) return;
          const mod = modRef.current;
          if (mod) {
            const info = classifyIronError(err, mod);
            reportError("PCC_REMOTE_RDP_SESSION_ERR", new Error(`${info.code}: ${info.message}`));
            callbacksRef.current.onDisconnected(info.message, info.code);
          } else {
            reportError("PCC_REMOTE_RDP_INIT_ERR", err);
            callbacksRef.current.onDisconnected(
              err instanceof Error ? err.message : "Failed to initialize IronRDP WASM",
              "init_failed",
            );
          }
        }
      })();

      return () => {
        disposed = true;
        if (mouseThrottleTimerRef.current) {
          clearTimeout(mouseThrottleTimerRef.current);
          mouseThrottleTimerRef.current = null;
        }
        pendingMouseCoordsRef.current = null;
        if (activeSession) {
          try {
            activeSession.releaseAllInputs();
            activeSession.shutdown();
          } catch {
            // Session may already be terminated.
          }
        }
        sessionRef.current = null;
      };
    }, [wsUrl, proxyToken, destination, credentials.username, credentials.password, credentials.domain, width, height]);

    // Map DOM pointer coordinates to the canvas's internal framebuffer coordinates.
    const toCanvasCoords = (event: React.MouseEvent<HTMLCanvasElement>): { x: number; y: number } => {
      const canvas = canvasRef.current;
      if (!canvas) return { x: 0, y: 0 };
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
      const x = Math.round(((event.clientX - rect.left) / rect.width) * canvas.width);
      const y = Math.round(((event.clientY - rect.top) / rect.height) * canvas.height);
      return {
        x: Math.max(0, Math.min(canvas.width - 1, x)),
        y: Math.max(0, Math.min(canvas.height - 1, y)),
      };
    };

    const sendEvent = (makeEvent: (mod: typeof IronRdpModule) => IronRdpModule.DeviceEvent) => {
      const session = sessionRef.current;
      const mod = modRef.current;
      if (!session || !mod) return;
      try {
        const tx = new mod.InputTransaction();
        tx.addEvent(makeEvent(mod));
        session.applyInputs(tx);
      } catch {
        // Ignore transient input errors if session is disconnecting.
      }
    };

    const flushPendingMouseMove = () => {
      if (mouseThrottleTimerRef.current) {
        clearTimeout(mouseThrottleTimerRef.current);
        mouseThrottleTimerRef.current = null;
      }
      const pending = pendingMouseCoordsRef.current;
      if (!pending) return;
      pendingMouseCoordsRef.current = null;
      lastMouseSentAtRef.current = performance.now();
      sendEvent((mod) => mod.DeviceEvent.mouseMove(pending.x, pending.y));
    };

    const handleMouseMove = (event: React.MouseEvent<HTMLCanvasElement>) => {
      const coords = toCanvasCoords(event);
      const now = performance.now();
      const elapsed = now - lastMouseSentAtRef.current;
      // Coalesce high-frequency pointer moves (~33fps) to avoid saturating high-RTT SSH tunnels.
      if (elapsed >= 30) {
        if (mouseThrottleTimerRef.current) {
          clearTimeout(mouseThrottleTimerRef.current);
          mouseThrottleTimerRef.current = null;
        }
        pendingMouseCoordsRef.current = null;
        lastMouseSentAtRef.current = now;
        sendEvent((mod) => mod.DeviceEvent.mouseMove(coords.x, coords.y));
        return;
      }
      pendingMouseCoordsRef.current = coords;
      if (!mouseThrottleTimerRef.current) {
        mouseThrottleTimerRef.current = setTimeout(() => {
          mouseThrottleTimerRef.current = null;
          flushPendingMouseMove();
        }, Math.max(4, 30 - elapsed));
      }
    };

    const handleMouseDown = (event: React.MouseEvent<HTMLCanvasElement>) => {
      event.preventDefault();
      canvasRef.current?.focus();
      if (mouseThrottleTimerRef.current) {
        clearTimeout(mouseThrottleTimerRef.current);
        mouseThrottleTimerRef.current = null;
      }
      pendingMouseCoordsRef.current = null;
      const { x, y } = toCanvasCoords(event);
      lastMouseSentAtRef.current = performance.now();
      const button = domButtonToIronRdp(event.button);
      if (button === null) return;
      const session = sessionRef.current;
      const mod = modRef.current;
      if (!session || !mod) return;
      try {
        const tx = new mod.InputTransaction();
        tx.addEvent(mod.DeviceEvent.mouseMove(x, y));
        tx.addEvent(mod.DeviceEvent.mouseButtonPressed(button));
        session.applyInputs(tx);
      } catch {
        // Ignore transient input errors during teardown.
      }
    };

    const handleMouseUp = (event: React.MouseEvent<HTMLCanvasElement>) => {
      event.preventDefault();
      flushPendingMouseMove();
      const button = domButtonToIronRdp(event.button);
      if (button === null) return;
      sendEvent((mod) => mod.DeviceEvent.mouseButtonReleased(button));
    };

    const handleWheel = (event: React.WheelEvent<HTMLCanvasElement>) => {
      event.preventDefault();
      const session = sessionRef.current;
      const mod = modRef.current;
      if (!session || !mod) return;
      try {
        const tx = new mod.InputTransaction();
        if (event.deltaY !== 0) {
          const amount = event.deltaY < 0 ? 120 : -120;
          tx.addEvent(mod.DeviceEvent.wheelRotations(true, amount, mod.RotationUnit.Pixel));
        }
        if (event.deltaX !== 0) {
          const amount = event.deltaX > 0 ? 120 : -120;
          tx.addEvent(mod.DeviceEvent.wheelRotations(false, amount, mod.RotationUnit.Pixel));
        }
        session.applyInputs(tx);
      } catch {
        // Ignore wheel errors during teardown.
      }
    };

    const handleKeyDown = (event: React.KeyboardEvent<HTMLCanvasElement>) => {
      event.preventDefault();
      event.stopPropagation();
      const scancode = lookupRdpScancode(event.code);
      if (scancode !== null) {
        sendEvent((mod) => mod.DeviceEvent.keyPressed(scancode));
        return;
      }
      if (event.key.length === 1) {
        sendEvent((mod) => mod.DeviceEvent.unicodePressed(event.key));
      }
    };

    const handleKeyUp = (event: React.KeyboardEvent<HTMLCanvasElement>) => {
      event.preventDefault();
      event.stopPropagation();
      const scancode = lookupRdpScancode(event.code);
      if (scancode !== null) {
        sendEvent((mod) => mod.DeviceEvent.keyReleased(scancode));
        return;
      }
      if (event.key.length === 1) {
        sendEvent((mod) => mod.DeviceEvent.unicodeReleased(event.key));
      }
    };

    const handleBlur = () => {
      try {
        sessionRef.current?.releaseAllInputs();
      } catch {
        // Session may already be closed.
      }
    };

    return (
      <div
        className={`relative flex h-full w-full bg-[#0f0f12] ${
          scaleViewport ? "items-center justify-center overflow-hidden" : "overflow-auto"
        }`}
      >
        <canvas
          ref={canvasRef}
          tabIndex={0}
          style={{ cursor: cursorStyle }}
          className={
            scaleViewport
              ? "max-h-full max-w-full object-contain outline-none"
              : "shrink-0 outline-none"
          }
          onMouseMove={handleMouseMove}
          onMouseDown={handleMouseDown}
          onMouseUp={handleMouseUp}
          onWheel={handleWheel}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onBlur={handleBlur}
          onContextMenu={(e) => e.preventDefault()}
        />
        {loadingWasm && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#0f0f12]/80 text-xs text-zinc-400">
            RDP WASM...
          </div>
        )}
      </div>
    );
  },
);
