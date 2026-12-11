import { z } from "zod";
import {
  PCC_REMOTE_DEFAULT_TIMEOUT_MS,
  PCC_REMOTE_MAX_TIMEOUT_MS,
  PCC_REMOTE_MIN_TIMEOUT_MS,
  type PccRemoteDesktopLaunchAppRequest,
  type PccRemoteDesktopOpenNativeRdpRequest,
  type PccRemoteDesktopProvisionRequest,
  type PccRemoteDesktopStartRequest,
  type PccRemoteDoctorRequest,
  type PccRemoteProfile,
  type PccRemoteProvisionRequest,
  type PccRemoteSettings,
} from "../types/pcc-remote";

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
// ssh treats a leading "-" as an option flag; reject leading dash and whitespace.
const SSH_HOST_RE = /^([^-\s]\S*)?$/;
// CC_REMOTE_SSH is split on whitespace by cc-remote; disallow control chars and shell operators.
const UNSAFE_SSH_COMMAND_RE = /[\r\n\0;|&`$<>]/;
const UNSAFE_PATH_RE = /[\r\n\0]/;

export const PccRemoteProfileIdSchema = z
  .string()
  .trim()
  .regex(PROFILE_ID_RE, "Profile ID must be lowercase letters, numbers, '-' or '_'");

export const PccRemoteHostSchema = z
  .string()
  .trim()
  .max(255, "SSH host is too long")
  .regex(SSH_HOST_RE, "SSH host must be a single destination without spaces or a leading '-'");

export const PccRemoteSshCommandSchema = z
  .string()
  .trim()
  .max(512, "SSH command is too long")
  .refine(
    (value) => !UNSAFE_SSH_COMMAND_RE.test(value),
    "SSH command must not contain shell operators or newlines",
  );

const PccRemoteBinaryPathSchema = z
  .string()
  .trim()
  .max(1024, "Binary path is too long")
  .refine(
    (value) => !UNSAFE_PATH_RE.test(value),
    "Binary path must not contain newlines or NUL bytes",
  );

const PccRemoteStartupTimeoutSchema = z
  .number()
  .int()
  .min(PCC_REMOTE_MIN_TIMEOUT_MS)
  .max(PCC_REMOTE_MAX_TIMEOUT_MS);

export const PccRemoteProfileSchema = z.object({
  id: PccRemoteProfileIdSchema,
  name: z.string().trim().min(1, "Profile name is required").max(64, "Profile name is too long"),
  enabled: z.boolean(),
  host: PccRemoteHostSchema,
  sshCommand: PccRemoteSshCommandSchema,
  startupTimeoutMs: PccRemoteStartupTimeoutSchema.default(PCC_REMOTE_DEFAULT_TIMEOUT_MS),
}) satisfies z.ZodType<PccRemoteProfile>;

export const PccRemoteSettingsSchema = z
  .object({
    binaryPath: PccRemoteBinaryPathSchema,
    profiles: z.array(PccRemoteProfileSchema).max(32, "At most 32 remote host profiles are supported"),
  })
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    data.profiles.forEach((profile, index) => {
      if (seen.has(profile.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["profiles", index, "id"],
          message: `Duplicate profile ID "${profile.id}"`,
        });
      }
      seen.add(profile.id);
    });
  }) satisfies z.ZodType<PccRemoteSettings>;

export const PccRemoteDoctorRequestSchema = z.object({
  binaryPath: PccRemoteBinaryPathSchema.optional(),
  host: PccRemoteHostSchema,
  sshCommand: PccRemoteSshCommandSchema,
  startupTimeoutMs: PccRemoteStartupTimeoutSchema.optional(),
}) satisfies z.ZodType<PccRemoteDoctorRequest>;

const PROVISION_RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const PccRemoteProvisionRequestSchema = z
  .object({
    runId: z.string().trim().regex(PROVISION_RUN_ID_RE, "Invalid provisioning run ID"),
    binaryPath: PccRemoteBinaryPathSchema.optional(),
    host: PccRemoteHostSchema,
    sshCommand: PccRemoteSshCommandSchema,
    sshPassword: z
      .string()
      .max(512, "SSH password is too long")
      .refine((v) => !UNSAFE_PATH_RE.test(v), "SSH password must not contain newlines")
      .optional(),
    upstreamMode: z.enum(["keep", "dpcc", "custom"]),
    customBaseUrl: z
      .string()
      .trim()
      .max(512, "Base URL is too long")
      .refine((v) => !v || /^https?:\/\/\S+$/i.test(v), "Base URL must start with http:// or https://")
      .optional(),
    customAuthToken: z
      .string()
      .trim()
      .max(1024, "Auth token is too long")
      .refine((v) => !UNSAFE_PATH_RE.test(v), "Auth token must not contain newlines")
      .optional(),
    customModel: z
      .string()
      .trim()
      .max(128, "Model ID is too long")
      .refine((v) => !UNSAFE_PATH_RE.test(v), "Model ID must not contain newlines")
      .optional(),
    startupTimeoutMs: PccRemoteStartupTimeoutSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.upstreamMode === "custom") {
      if (!data.customBaseUrl?.trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["customBaseUrl"],
          message: "Custom gateway Base URL is required",
        });
      }
      if (!data.customAuthToken?.trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["customAuthToken"],
          message: "Custom gateway auth token is required",
        });
      }
    }
  }) satisfies z.ZodType<PccRemoteProvisionRequest>;

const DESKTOP_SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export const PccRemoteDesktopSessionIdSchema = z
  .string()
  .trim()
  .regex(DESKTOP_SESSION_ID_RE, "Invalid remote desktop session ID");

export const PccRemoteDesktopStartRequestSchema = z.object({
  profileId: PccRemoteProfileIdSchema,
  protocol: z.enum(["auto", "vnc", "rdp"]).optional(),
  linuxMode: z.enum(["auto", "existing-vnc", "xvfb"]).optional(),
  vncPort: z.number().int().min(1024).max(65535).optional(),
  rdpPort: z.number().int().min(1).max(65535).optional(),
  width: z.number().int().min(640).max(3840).optional(),
  height: z.number().int().min(480).max(2160).optional(),
}) satisfies z.ZodType<PccRemoteDesktopStartRequest>;

export const PccRemoteDesktopProvisionRequestSchema = z.object({
  runId: z.string().trim().regex(PROVISION_RUN_ID_RE, "Invalid provisioning run ID"),
  profileId: PccRemoteProfileIdSchema,
}) satisfies z.ZodType<PccRemoteDesktopProvisionRequest>;

export const PccRemoteDesktopLaunchAppRequestSchema = z.object({
  sessionId: PccRemoteDesktopSessionIdSchema,
  preset: z.enum(["terminal", "browser", "custom"]),
  command: z
    .string()
    .trim()
    .max(512, "Command is too long")
    .refine((value) => !UNSAFE_PATH_RE.test(value), "Command must not contain newlines")
    .optional(),
}) satisfies z.ZodType<PccRemoteDesktopLaunchAppRequest>;

export const PccRemoteDesktopOpenNativeRdpRequestSchema = z.object({
  profileId: PccRemoteProfileIdSchema,
  sessionId: PccRemoteDesktopSessionIdSchema.optional(),
  username: z
    .string()
    .trim()
    .max(128, "Username is too long")
    .refine((value) => !UNSAFE_PATH_RE.test(value), "Username must not contain newlines")
    .optional(),
}) satisfies z.ZodType<PccRemoteDesktopOpenNativeRdpRequest>;
