import net from "node:net";
import tls from "node:tls";
import type { IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer, type RawData } from "ws";

/**
 * RDCleanPath PDU version 1 (RDP default port 3389 + 1 = 3390),
 * matching Devolutions `ironrdp-rdcleanpath` and `ironrdp-wasm`.
 */
export const RDCLEANPATH_VERSION_1 = 3390;

export const RDCLEANPATH_ERROR_GENERAL = 1;
export const RDCLEANPATH_ERROR_TARGET_UNREACHABLE = 103;

const ASN1_TAG_INTEGER = 0x02;
const ASN1_TAG_OCTET_STRING = 0x04;
const ASN1_TAG_UTF8_STRING = 0x0c;
const ASN1_TAG_SEQUENCE = 0x30;

// ── Minimal ASN.1 DER encoder / decoder ──

function encodeDerLength(length: number): Buffer {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function encodeDerTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);
}

function encodeDerContextExplicit(tagNumber: number, inner: Buffer): Buffer {
  return encodeDerTlv(0xa0 | (tagNumber & 0x1f), inner);
}

export function encodeDerInteger(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`Expected non-negative integer, received ${value}`);
  }
  if (value === 0) {
    return encodeDerTlv(ASN1_TAG_INTEGER, Buffer.from([0x00]));
  }
  const bytes: number[] = [];
  let remaining = value;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining = Math.floor(remaining / 256);
  }
  // Prefix 0x00 when the high bit is set so ASN.1 treats it as positive.
  if ((bytes[0] ?? 0) & 0x80) {
    bytes.unshift(0x00);
  }
  return encodeDerTlv(ASN1_TAG_INTEGER, Buffer.from(bytes));
}

function encodeDerOctetString(data: Buffer): Buffer {
  return encodeDerTlv(ASN1_TAG_OCTET_STRING, data);
}

function encodeDerUtf8String(text: string): Buffer {
  return encodeDerTlv(ASN1_TAG_UTF8_STRING, Buffer.from(text, "utf8"));
}

function encodeDerSequence(items: Buffer[]): Buffer {
  return encodeDerTlv(ASN1_TAG_SEQUENCE, Buffer.concat(items));
}

interface DerNode {
  tag: number;
  value: Buffer;
  nextOffset: number;
}

function readDerNode(buf: Buffer, offset: number): DerNode {
  if (offset >= buf.length) {
    throw new Error("DER: unexpected end of buffer reading tag");
  }
  const tag = buf[offset]!;
  let cursor = offset + 1;
  if (cursor >= buf.length) {
    throw new Error("DER: unexpected end of buffer reading length");
  }
  const firstLen = buf[cursor]!;
  cursor += 1;

  let length: number;
  if ((firstLen & 0x80) === 0) {
    length = firstLen;
  } else {
    const numBytes = firstLen & 0x7f;
    if (numBytes === 0 || numBytes > 4 || cursor + numBytes > buf.length) {
      throw new Error("DER: invalid length encoding");
    }
    length = 0;
    for (let i = 0; i < numBytes; i++) {
      length = (length << 8) | buf[cursor + i]!;
    }
    cursor += numBytes;
  }

  if (cursor + length > buf.length) {
    throw new Error("DER: value exceeds buffer bounds");
  }

  return {
    tag,
    value: buf.subarray(cursor, cursor + length),
    nextOffset: cursor + length,
  };
}

function decodeDerInteger(node: DerNode): number {
  if (node.tag !== ASN1_TAG_INTEGER || node.value.length === 0) {
    throw new Error(`DER: expected INTEGER (0x02), got 0x${node.tag.toString(16)}`);
  }
  let value = 0;
  for (let i = 0; i < node.value.length; i++) {
    value = value * 256 + node.value[i]!;
  }
  return value;
}

function decodeDerUtf8(node: DerNode): string {
  if (node.tag !== ASN1_TAG_UTF8_STRING) {
    throw new Error(`DER: expected UTF8String (0x0c), got 0x${node.tag.toString(16)}`);
  }
  return node.value.toString("utf8");
}

function decodeDerOctetString(node: DerNode): Buffer {
  if (node.tag !== ASN1_TAG_OCTET_STRING) {
    throw new Error(`DER: expected OCTET STRING (0x04), got 0x${node.tag.toString(16)}`);
  }
  return Buffer.from(node.value);
}

// ── RDCleanPath PDU codecs ──

export interface RDCleanPathRequest {
  version: number;
  destination: string;
  proxyAuth: string;
  preconnectionBlob?: string;
  x224ConnectionPdu: Buffer;
}

export interface RDCleanPathResponseInput {
  x224ConnectionPdu: Buffer;
  serverCertChain: Buffer[];
  serverAddr: string;
}

export interface RDCleanPathErrorInput {
  errorCode: number;
  httpStatusCode?: number;
  wsaLastError?: number;
  tlsAlertCode?: number;
}

export function parseRDCleanPathRequest(raw: Buffer): RDCleanPathRequest {
  const root = readDerNode(raw, 0);
  if (root.tag !== ASN1_TAG_SEQUENCE) {
    throw new Error(`RDCleanPath: expected SEQUENCE, got 0x${root.tag.toString(16)}`);
  }

  let version: number | undefined;
  let destination: string | undefined;
  let proxyAuth: string | undefined;
  let preconnectionBlob: string | undefined;
  let x224ConnectionPdu: Buffer | undefined;

  let offset = 0;
  while (offset < root.value.length) {
    const field = readDerNode(root.value, offset);
    offset = field.nextOffset;
    if ((field.tag & 0xe0) !== 0xa0) {
      continue;
    }
    const tagNumber = field.tag & 0x1f;
    const inner = readDerNode(field.value, 0);

    switch (tagNumber) {
      case 0:
        version = decodeDerInteger(inner);
        break;
      case 2:
        destination = decodeDerUtf8(inner);
        break;
      case 3:
        proxyAuth = decodeDerUtf8(inner);
        break;
      case 5:
        preconnectionBlob = decodeDerUtf8(inner);
        break;
      case 6:
        x224ConnectionPdu = decodeDerOctetString(inner);
        break;
      default:
        break;
    }
  }

  if (version === undefined) {
    throw new Error("RDCleanPath: missing version field [0]");
  }
  if (destination === undefined) {
    throw new Error("RDCleanPath: missing destination field [2]");
  }
  if (proxyAuth === undefined) {
    throw new Error("RDCleanPath: missing proxy_auth field [3]");
  }
  if (!x224ConnectionPdu || x224ConnectionPdu.length === 0) {
    throw new Error("RDCleanPath: missing x224_connection_pdu field [6]");
  }

  return {
    version,
    destination,
    proxyAuth,
    ...(preconnectionBlob !== undefined ? { preconnectionBlob } : {}),
    x224ConnectionPdu,
  };
}

export function encodeRDCleanPathResponse(input: RDCleanPathResponseInput): Buffer {
  const fields: Buffer[] = [
    encodeDerContextExplicit(0, encodeDerInteger(RDCLEANPATH_VERSION_1)),
    encodeDerContextExplicit(6, encodeDerOctetString(input.x224ConnectionPdu)),
    encodeDerContextExplicit(
      7,
      encodeDerSequence(input.serverCertChain.map((cert) => encodeDerOctetString(cert))),
    ),
    encodeDerContextExplicit(9, encodeDerUtf8String(input.serverAddr)),
  ];
  return encodeDerSequence(fields);
}

export function encodeRDCleanPathError(input: RDCleanPathErrorInput): Buffer {
  const errFields: Buffer[] = [
    encodeDerContextExplicit(0, encodeDerInteger(input.errorCode)),
  ];
  if (input.httpStatusCode !== undefined) {
    errFields.push(encodeDerContextExplicit(1, encodeDerInteger(input.httpStatusCode)));
  }
  if (input.wsaLastError !== undefined) {
    errFields.push(encodeDerContextExplicit(2, encodeDerInteger(input.wsaLastError)));
  }
  if (input.tlsAlertCode !== undefined) {
    errFields.push(encodeDerContextExplicit(3, encodeDerInteger(input.tlsAlertCode)));
  }
  return encodeDerSequence([
    encodeDerContextExplicit(0, encodeDerInteger(RDCLEANPATH_VERSION_1)),
    encodeDerContextExplicit(1, encodeDerSequence(errFields)),
  ]);
}

// ── TPKT / X.224 Connection Confirm reader ──

function readTpktFrame(socket: net.Socket, timeoutMs = 15_000): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(new Error("Timed out waiting for RDP X.224 Connection Confirm"));
    }, timeoutMs);

    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error("RDP server closed connection before X.224 confirm"));

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      if (buffer[0] !== 0x03) {
        fail(new Error(`Unexpected TPKT version byte: 0x${buffer[0]!.toString(16)}`));
        return;
      }
      const frameLen = buffer.readUInt16BE(2);
      if (frameLen < 4) {
        fail(new Error(`Invalid TPKT frame length: ${frameLen}`));
        return;
      }
      if (buffer.length >= frameLen) {
        settled = true;
        cleanup();
        const frame = buffer.subarray(0, frameLen);
        const remainder = buffer.subarray(frameLen);
        if (remainder.length > 0) {
          socket.unshift(remainder);
        }
        resolve(frame);
      }
    };

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function collectPeerCertChain(tlsSocket: tls.TLSSocket): Buffer[] {
  const certs: Buffer[] = [];
  const seen = new Set<string>();
  let current = tlsSocket.getPeerCertificate(true);

  while (current && Buffer.isBuffer(current.raw) && current.raw.length > 0) {
    const fingerprint = current.fingerprint256 || current.raw.toString("base64");
    if (seen.has(fingerprint)) break;
    seen.add(fingerprint);
    certs.push(Buffer.from(current.raw));
    const next = current.issuerCertificate;
    if (!next || next === current) break;
    current = next;
  }

  return certs;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function extractQueryToken(req: IncomingMessage): string | null {
  if (!req.url) return null;
  try {
    const parsed = new URL(req.url, "http://127.0.0.1");
    return parsed.searchParams.get("token");
  } catch {
    // Malformed request URL; fail closed.
    return null;
  }
}

// ── Loopback RDCleanPath WebSocket bridge ──

export interface LoopbackBridgeHandle {
  port: number;
  wsUrl: string;
  close: () => Promise<void>;
}

export interface RdpCleanPathBridgeOptions {
  /** Strictly pinned local SSH tunnel target (always 127.0.0.1). */
  targetHost: string;
  targetPort: number;
  /** Short-lived random token required in both WS query string and RDCleanPath proxyAuth. */
  expectedToken: string;
  /** Reported resolved server address string inside RDCleanPath response [9]. */
  reportedServerAddr?: string;
}

export async function createRdpCleanPathBridge(
  options: RdpCleanPathBridgeOptions,
): Promise<LoopbackBridgeHandle> {
  const { targetHost, targetPort, expectedToken } = options;
  const reportedServerAddr = options.reportedServerAddr ?? `${targetHost}:${targetPort}`;
  const activeSockets = new Set<net.Socket | tls.TLSSocket>();

  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    perMessageDeflate: false,
  });

  await new Promise<void>((resolve, reject) => {
    wss.once("listening", () => resolve());
    wss.once("error", reject);
  });

  const addr = wss.address();
  if (!addr || typeof addr === "string") {
    wss.close();
    throw new Error("Failed to bind loopback RDCleanPath WebSocket server");
  }
  const wsPort = addr.port;

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const queryToken = extractQueryToken(req);
    if (queryToken !== expectedToken) {
      ws.close(1008, "Unauthorized");
      return;
    }

    let handshakeComplete = false;
    let upstreamSocket: tls.TLSSocket | null = null;
    const pendingClientFrames: Buffer[] = [];

    const cleanupUpstream = () => {
      if (upstreamSocket) {
        activeSockets.delete(upstreamSocket);
        upstreamSocket.destroy();
        upstreamSocket = null;
      }
    };

    const sendRdpError = (input: RDCleanPathErrorInput) => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(encodeRDCleanPathError(input), { binary: true });
        } catch {
          // Socket may already be closing.
        }
      }
    };

    ws.on("close", cleanupUpstream);
    ws.on("error", cleanupUpstream);

    ws.on("message", (raw: RawData) => {
      const payload = rawDataToBuffer(raw);

      if (handshakeComplete) {
        if (upstreamSocket && !upstreamSocket.destroyed) {
          upstreamSocket.write(payload);
        }
        return;
      }

      if (pendingClientFrames.length > 0) {
        pendingClientFrames.push(payload);
        return;
      }

      // First frame is the DER-encoded RDCleanPath request.
      pendingClientFrames.push(Buffer.alloc(0));

      void (async () => {
        let request: RDCleanPathRequest;
        try {
          request = parseRDCleanPathRequest(payload);
        } catch {
          sendRdpError({ errorCode: RDCLEANPATH_ERROR_GENERAL, httpStatusCode: 400 });
          ws.close(1002, "Invalid RDCleanPath request");
          return;
        }

        if (request.version !== RDCLEANPATH_VERSION_1) {
          sendRdpError({ errorCode: RDCLEANPATH_ERROR_GENERAL, httpStatusCode: 400 });
          ws.close(1002, "Unsupported RDCleanPath version");
          return;
        }

        if (request.proxyAuth !== expectedToken) {
          sendRdpError({ errorCode: RDCLEANPATH_ERROR_GENERAL, httpStatusCode: 403 });
          ws.close(1008, "Invalid proxy auth token");
          return;
        }

        const tcpSocket = net.createConnection({ host: targetHost, port: targetPort });
        tcpSocket.setNoDelay(true);
        activeSockets.add(tcpSocket);

        try {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("TCP connect timeout")), 15_000);
            tcpSocket.once("connect", () => {
              clearTimeout(timer);
              resolve();
            });
            tcpSocket.once("error", (err) => {
              clearTimeout(timer);
              reject(err);
            });
          });

          if (request.preconnectionBlob) {
            tcpSocket.write(Buffer.from(`${request.preconnectionBlob}\r\n`, "utf8"));
          }
          tcpSocket.write(request.x224ConnectionPdu);

          const x224Confirm = await readTpktFrame(tcpSocket, 15_000);

          // Upgrade the RDP TCP connection to TLS (Windows RDP hosts typically use self-signed certs).
          const tlsSocket = tls.connect({
            socket: tcpSocket,
            rejectUnauthorized: false,
            minVersion: "TLSv1.2",
          });
          tlsSocket.setNoDelay(true);
          activeSockets.delete(tcpSocket);
          activeSockets.add(tlsSocket);
          upstreamSocket = tlsSocket;

          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("RDP TLS handshake timeout")), 15_000);
            tlsSocket.once("secureConnect", () => {
              clearTimeout(timer);
              resolve();
            });
            tlsSocket.once("error", (err) => {
              clearTimeout(timer);
              reject(err);
            });
            tlsSocket.once("close", () => {
              clearTimeout(timer);
              reject(new Error("RDP server closed during TLS handshake"));
            });
          });

          const certChain = collectPeerCertChain(tlsSocket);
          if (certChain.length === 0) {
            throw new Error("RDP server presented no TLS certificate");
          }

          const responsePdu = encodeRDCleanPathResponse({
            x224ConnectionPdu: x224Confirm,
            serverCertChain: certChain,
            serverAddr: reportedServerAddr,
          });

          if (ws.readyState !== WebSocket.OPEN) {
            cleanupUpstream();
            return;
          }

          ws.send(responsePdu, { binary: true });
          handshakeComplete = true;

          // Flush any frames buffered after the handshake request.
          for (let i = 1; i < pendingClientFrames.length; i++) {
            const queued = pendingClientFrames[i]!;
            if (queued.length > 0 && !tlsSocket.destroyed) {
              tlsSocket.write(queued);
            }
          }
          pendingClientFrames.length = 0;

          tlsSocket.on("data", (chunk: Buffer) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(chunk, { binary: true });
            }
          });
          tlsSocket.on("close", () => {
            activeSockets.delete(tlsSocket);
            if (ws.readyState === WebSocket.OPEN) {
              ws.close(1000, "Upstream RDP closed");
            }
          });
          tlsSocket.on("error", () => {
            activeSockets.delete(tlsSocket);
            if (ws.readyState === WebSocket.OPEN) {
              ws.close(1011, "Upstream RDP error");
            }
          });
        } catch {
          activeSockets.delete(tcpSocket);
          tcpSocket.destroy();
          cleanupUpstream();
          sendRdpError({
            errorCode: RDCLEANPATH_ERROR_TARGET_UNREACHABLE,
            httpStatusCode: 502,
          });
          ws.close(1011, "RDP upstream connection failed");
        }
      })();
    });
  });

  return {
    port: wsPort,
    wsUrl: `ws://127.0.0.1:${wsPort}?token=${encodeURIComponent(expectedToken)}`,
    close: async () => {
      for (const client of wss.clients) {
        try {
          client.close(1001, "Desktop session closed");
        } catch {
          // Client may already be closed.
        }
      }
      for (const sock of activeSockets) {
        sock.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    },
  };
}

/**
 * Loopback-only binary WebSocket-to-TCP proxy (websockify-compatible) for `@novnc/novnc`.
 * Strictly pinned to the session's local SSH tunnel port and guarded by a random token.
 */
export async function createVncTcpBridge(options: {
  targetHost: string;
  targetPort: number;
  expectedToken: string;
}): Promise<LoopbackBridgeHandle> {
  const { targetHost, targetPort, expectedToken } = options;
  const activeSockets = new Set<net.Socket>();

  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    perMessageDeflate: false,
    handleProtocols: (protocols) => {
      if (protocols.has("binary")) return "binary";
      return false;
    },
  });

  await new Promise<void>((resolve, reject) => {
    wss.once("listening", () => resolve());
    wss.once("error", reject);
  });

  const addr = wss.address();
  if (!addr || typeof addr === "string") {
    wss.close();
    throw new Error("Failed to bind loopback VNC WebSocket server");
  }
  const wsPort = addr.port;

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const queryToken = extractQueryToken(req);
    if (queryToken !== expectedToken) {
      ws.close(1008, "Unauthorized");
      return;
    }

    const tcpSocket = net.createConnection({ host: targetHost, port: targetPort });
    tcpSocket.setNoDelay(true);
    activeSockets.add(tcpSocket);

    tcpSocket.on("data", (chunk: Buffer) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(chunk, { binary: true });
      }
    });

    tcpSocket.on("close", () => {
      activeSockets.delete(tcpSocket);
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, "VNC upstream closed");
      }
    });

    tcpSocket.on("error", () => {
      activeSockets.delete(tcpSocket);
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1011, "VNC upstream error");
      }
    });

    ws.on("message", (raw: RawData) => {
      if (!tcpSocket.destroyed) {
        tcpSocket.write(rawDataToBuffer(raw));
      }
    });

    ws.on("close", () => {
      activeSockets.delete(tcpSocket);
      tcpSocket.destroy();
    });

    ws.on("error", () => {
      activeSockets.delete(tcpSocket);
      tcpSocket.destroy();
    });
  });

  return {
    port: wsPort,
    wsUrl: `ws://127.0.0.1:${wsPort}?token=${encodeURIComponent(expectedToken)}`,
    close: async () => {
      for (const client of wss.clients) {
        try {
          client.close(1001, "Desktop session closed");
        } catch {
          // Client may already be closed.
        }
      }
      for (const sock of activeSockets) {
        sock.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    },
  };
}
