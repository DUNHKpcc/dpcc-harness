import { describe, expect, it } from "vitest";
import {
  PccRemoteDesktopProvisionRequestSchema,
  PccRemoteDesktopSessionIdSchema,
  PccRemoteDesktopStartRequestSchema,
  PccRemoteDoctorRequestSchema,
  PccRemoteProfileSchema,
  PccRemoteProvisionRequestSchema,
  PccRemoteSettingsSchema,
} from "../pcc-remote-schema";
import {
  extractPccRemoteProfileId,
  isPccRemoteAgentId,
  toPccRemoteAgentId,
} from "../../types/pcc-remote";

describe("PCC Remote shared Zod contracts", () => {
  it("accepts valid multi-host profile settings", () => {
    const parsed = PccRemoteSettingsSchema.parse({
      binaryPath: "",
      profiles: [
        {
          id: "devbox",
          name: "PCC Remote · devbox",
          enabled: true,
          host: "devbox",
          sshCommand: "ssh -p 2222 -i ~/.ssh/id_ed25519",
          startupTimeoutMs: 30_000,
        },
        {
          id: "gpu-cluster",
          name: "PCC Remote · GPU",
          enabled: false,
          host: "alice@gpu.example.com",
          sshCommand: "",
          startupTimeoutMs: 60_000,
        },
      ],
    });
    expect(parsed.profiles).toHaveLength(2);
    expect(toPccRemoteAgentId("devbox")).toBe("pcc-remote:devbox");
    expect(isPccRemoteAgentId("pcc-remote:devbox")).toBe(true);
    expect(isPccRemoteAgentId("pi-acp")).toBe(false);
    expect(extractPccRemoteProfileId("pcc-remote:devbox")).toBe("devbox");
  });

  it("rejects ssh option injection, embedded whitespace, and duplicate profile IDs", () => {
    expect(
      PccRemoteProfileSchema.safeParse({
        id: "bad-host",
        name: "Bad",
        enabled: true,
        host: "-oProxyCommand=evil",
        sshCommand: "",
        startupTimeoutMs: 30_000,
      }).success,
    ).toBe(false);

    expect(
      PccRemoteProfileSchema.safeParse({
        id: "space-host",
        name: "Bad",
        enabled: true,
        host: "user@host extra",
        sshCommand: "",
        startupTimeoutMs: 30_000,
      }).success,
    ).toBe(false);

    expect(
      PccRemoteDoctorRequestSchema.safeParse({
        host: "devbox",
        sshCommand: "ssh; rm -rf /",
      }).success,
    ).toBe(false);

    expect(
      PccRemoteSettingsSchema.safeParse({
        binaryPath: "",
        profiles: [
          { id: "dup", name: "A", enabled: true, host: "a", sshCommand: "", startupTimeoutMs: 30_000 },
          { id: "dup", name: "B", enabled: true, host: "b", sshCommand: "", startupTimeoutMs: 30_000 },
        ],
      }).success,
    ).toBe(false);
  });

  it("validates remote provisioning requests and requires custom gateway credentials when upstreamMode is custom", () => {
    expect(
      PccRemoteProvisionRequestSchema.safeParse({
        runId: "prov_abc123",
        host: "devbox",
        sshCommand: "ssh -p 2222",
        upstreamMode: "dpcc",
      }).success,
    ).toBe(true);

    expect(
      PccRemoteProvisionRequestSchema.safeParse({
        runId: "prov_abc124",
        host: "devbox",
        sshCommand: "",
        upstreamMode: "custom",
        customBaseUrl: "https://gateway.example.com",
        customAuthToken: "sk-test-token",
      }).success,
    ).toBe(true);

    expect(
      PccRemoteProvisionRequestSchema.safeParse({
        runId: "prov_abc125",
        host: "devbox",
        sshCommand: "",
        upstreamMode: "custom",
        customBaseUrl: "https://gateway.example.com",
      }).success,
    ).toBe(false);
  });

  it("validates PCC Remote visual desktop start, stop, and provision requests", () => {
    expect(
      PccRemoteDesktopStartRequestSchema.safeParse({
        profileId: "devbox",
        protocol: "auto",
        linuxMode: "xvfb",
        width: 1440,
        height: 900,
      }).success,
    ).toBe(true);

    expect(
      PccRemoteDesktopStartRequestSchema.safeParse({
        profileId: "devbox",
        width: 200,
      }).success,
    ).toBe(false);

    expect(
      PccRemoteDesktopProvisionRequestSchema.safeParse({
        runId: "rd-abc123",
        profileId: "devbox",
      }).success,
    ).toBe(true);

    expect(PccRemoteDesktopSessionIdSchema.safeParse("abc_12345678").success).toBe(true);
    expect(PccRemoteDesktopSessionIdSchema.safeParse("../bad").success).toBe(false);
  });
});
