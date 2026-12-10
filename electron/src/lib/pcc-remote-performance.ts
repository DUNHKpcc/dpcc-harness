import { execFile } from "node:child_process";
import { z } from "zod";
import { PccRemoteHostSchema, PccRemoteProfileIdSchema } from "@shared/contracts/pcc-remote-schema";
import type { PccRemotePerformanceResult } from "@shared/types/pcc-remote";
import { readPccRemoteSettings, resolveFallbackHost } from "./pcc-remote-config";
import { buildSshSpawnSpec } from "./pcc-remote-provision";

// One fixed read-only probe. Only summary data and executable names leave the
// host. Use the remote user's home filesystem for the disk measurement.
export const PCC_REMOTE_PERFORMANCE_SCRIPT = String.raw`
export LC_ALL=C
platform=$(uname -s)
architecture=$(uname -m)
cores=$(getconf _NPROCESSORS_ONLN 2>/dev/null)
case "$platform" in
  Linux)
    processor=$(awk -F ': *' '/^(model name|Hardware)[[:space:]]*:/ { print $2; exit }' /proc/cpuinfo)
    cpu=$( (head -n 1 /proc/stat; sleep 1; head -n 1 /proc/stat) | awk '
      {
        total=0; for (i=2; i<=9; i++) total+=$i
        idle=$5+$6
        if (NR==2 && total>previous) printf "%.1f",100*(1-(idle-previousIdle)/(total-previous))
        previous=total; previousIdle=idle
      }')
    memory=$(awk '/^MemTotal:/ { total=$2 } /^MemAvailable:/ { available=$2; found=1 }
      END { if (found) printf "%.0f\t%.0f", (total-available)*1024, total*1024 }' /proc/meminfo)
    ;;
  Darwin)
    cores=$(sysctl -n hw.logicalcpu)
    processor=$(sysctl -n machdep.cpu.brand_string 2>/dev/null)
    cpu=$(top -l 2 -s 1 -n 0 | awk '/^CPU usage:/ { idle=$7 } END { if (idle!="") printf "%.1f",100-idle }')
    total_memory=$(sysctl -n hw.memsize)
    memory=$(vm_stat | awk -v total="$total_memory" '
      NR==1 { page=$8 }
      /^Pages (free|inactive|speculative|purgeable):/ { available+=$NF }
      END { if (page>0 && total>0) printf "%.0f\t%.0f", (total-available*page > 0 ? total-available*page : 0), total }')
    ;;
  *)
    printf 'PCC_PERF_UNSUPPORTED\n'
    exit 0
    ;;
esac
if [ -z "$processor" ]; then processor=$architecture; fi
storage=$(df -Pk "$HOME" | awk 'NR==2 { printf "%.0f\t%.0f", $3*1024, $2*1024 }')
printf 'PCC_PERF_V1\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$platform" "$architecture" "$processor" "$cores" "$cpu" "$memory" "$storage"
ps -A -o pid=,pcpu=,rss=,comm= | sort -k2,2nr -k3,3nr | head -n 5 | awk '
  {
    pid=$1; cpu=$2; rss=$3
    sub(/^[[:space:]]*[0-9]+[[:space:]]+[^[:space:]]+[[:space:]]+[0-9]+[[:space:]]+/, "")
    sub(/^.*\//, "")
    gsub(/[[:cntrl:]]/, " ")
    printf "PCC_PERF_PROCESS\t%s\t%s\t%.0f\t%.160s\n",pid,cpu,rss*1024,$0
  }'
`;

const numberField = z.string().trim().regex(/^\d+(?:\.\d+)?$/).transform(Number).pipe(z.number().nonnegative());
const integerField = numberField.pipe(z.number().int().nonnegative());
const positiveField = numberField.pipe(z.number().int().positive());
const percentField = numberField.pipe(z.number().min(0).max(100));
const textField = z.string().trim().min(1).max(200);
const sampleFields = z.tuple([
  z.enum(["Linux", "Darwin"]), textField, textField, positiveField, percentField,
  integerField, positiveField, integerField, positiveField,
]);
const processFields = z.tuple([positiveField, numberField, integerField, textField]);
const cache = new Map<string, { expiresAt: number; pending: Promise<PccRemotePerformanceResult> }>();

export function parsePccRemotePerformance(output: string): PccRemotePerformanceResult {
  const lines = output.split(/\r?\n/);
  const marker = lines.findLastIndex((line) => line.startsWith("PCC_PERF_V1\t") || line === "PCC_PERF_UNSUPPORTED");
  if (lines[marker] === "PCC_PERF_UNSUPPORTED") return { ok: false, error: "unsupported_platform" };
  const sample = sampleFields.safeParse(lines[marker]?.split("\t").slice(1));
  if (!sample.success) return { ok: false, error: "invalid_sample" };

  const [platform, architecture, processor, logicalCores, cpuPercent, memoryUsed, memoryTotal, diskUsed, diskTotal] = sample.data;
  const processes = lines.slice(marker + 1).flatMap((line) => {
    if (!line.startsWith("PCC_PERF_PROCESS\t")) return [];
    const result = processFields.safeParse(line.split("\t").slice(1));
    if (!result.success) return [];
    const [pid, cpuPercent, memoryBytes, name] = result.data;
    return [{ pid, cpuPercent, memoryBytes, name }];
  }).slice(0, 5);

  return {
    ok: true,
    snapshot: {
      sampledAt: Date.now(), platform, architecture, processor, logicalCores, cpuPercent,
      memory: { usedBytes: Math.min(memoryUsed, memoryTotal), totalBytes: memoryTotal },
      storage: { usedBytes: Math.min(diskUsed, diskTotal), totalBytes: diskTotal },
      processes,
    },
  };
}

export async function getPccRemotePerformance(rawProfileId: unknown): Promise<PccRemotePerformanceResult> {
  const id = PccRemoteProfileIdSchema.safeParse(rawProfileId);
  if (!id.success) return { ok: false, error: "profile_unavailable" };
  const profile = readPccRemoteSettings().profiles.find((candidate) => candidate.id === id.data && candidate.enabled);
  if (!profile) return { ok: false, error: "profile_unavailable" };
  const host = PccRemoteHostSchema.safeParse(profile.host || resolveFallbackHost().host);
  if (!host.success || !host.data || host.data.includes("\0")) return { ok: false, error: "profile_unavailable" };
  const sshCommand = profile.sshCommand || process.env.CC_REMOTE_SSH || "";

  const now = Date.now();
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  const key = JSON.stringify([host.data, sshCommand]);
  const recent = cache.get(key);
  if (recent) return recent.pending;

  const { command, args } = buildSshSpawnSpec(sshCommand, host.data, "sh -s");
  const pending = new Promise<PccRemotePerformanceResult>((resolve) => {
    const child = execFile(command, args, {
      timeout: 15_000,
      killSignal: "SIGKILL",
      maxBuffer: 32_768,
      windowsHide: true,
    }, (error, stdout) => {
      resolve(error ? { ok: false, error: "ssh_failed" } : parsePccRemotePerformance(stdout));
    });
    child.stdin?.on("error", () => {
      // SSH can exit before reading stdin. The execFile callback owns the result.
    });
    child.stdin?.end(PCC_REMOTE_PERFORMANCE_SCRIPT);
  });
  cache.set(key, { expiresAt: now + 25_000, pending });
  return pending;
}
