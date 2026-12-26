import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { DeviceSession } from "./install";
import type { Artifact, Chip } from "./release";

const CHIP_ID = { esp32c3: 5, esp32c6: 13 };

/** A merged image with a valid bootloader header. */
export function image(chip: Chip, flashMb: number, size = 0x20000): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(size).map((_, i) => (i * 31) & 0xff);
  data[0] = 0xe9;
  data[3] = ({ 1: 0, 2: 1, 4: 2, 8: 3, 16: 4 } as Record<number, number>)[flashMb]! << 4;
  data[12] = CHIP_ID[chip];
  data[13] = 0;
  return data;
}

export const artifactOf = (data: Uint8Array, target: Chip, firmware = "altruist-urban"): Artifact => ({
  firmware, target, filename: `${firmware}-${target}.bin`, size: data.length, sha256: bytesToHex(sha256(data)),
});

/** The ROM bootloader of a device, recording what is done to it. */
export function fakeRom(
  over: Partial<{ chip: string; flash: number | undefined; security: Awaited<ReturnType<DeviceSession["security"]>> }> = {},
  calls: string[] = [],
) {
  const session: DeviceSession = {
    chipName: () => ("chip" in over ? over.chip! : "ESP32-C3"),
    flashBytes: async () => ("flash" in over ? over.flash : 4 << 20),
    security: async () => ("security" in over ? over.security : { secureBoot: false, flashEncryption: false, secureDownload: false }),
    write: async (data, progress) => {
      calls.push(`write ${data.length}`);
      progress(100);
    },
    reset: async () => void calls.push("reset"),
  };
  return { session, calls };
}

export const COMMIT = "7ea7a40312e1966d0eb23b112accb7e8c818d291";

/** A `fetch` that serves a nightly release of these images; a file set to `null` answers 404. */
export function fakeRelease(images: Uint8Array<ArrayBuffer>[], options: { commit?: string; files?: Record<string, BodyInit | null> } = {}) {
  const chips: Chip[] = ["esp32c3", "esp32c6"];
  const artifacts = images.map((data, i) => artifactOf(data, chips[i]!));
  const files: Record<string, BodyInit | null> = {
    "manifest.json": JSON.stringify({
      commit: options.commit ?? COMMIT,
      built_at: "2026-12-22T05:26:46.314Z",
      workflow_run: "https://github.com/akagi-dev/rohi-sdk/actions/runs/1",
      artifacts,
    }),
    ...Object.fromEntries(artifacts.map((a, i) => [a.filename, images[i]!])),
    ...options.files,
  };
  const requests: string[] = [];
  const fetch = async (input: RequestInfo | URL): Promise<Response> => {
    requests.push(String(input));
    const body = files[/^\/flasher\/firmware\/nightly\/([^?]+)\?/.exec(String(input))?.[1] ?? ""];
    return body == null ? new Response("not found", { status: 404 }) : new Response(body);
  };
  return { fetch, requests, artifacts };
}
