import type { ActionInfo, FieldValue, RecordsPage, StreamFile, StreamInfo } from "../../gen/rohi/control/v2/control_pb";
import { ControlError } from "../control/client";
import type { DeviceSession } from "./session";

/** Reading the multi-request results of an action: the pages of `Records` and the files of a `Stream`. */

export interface Records {
  records: FieldValue[][];
  /** More records exist on the device than were read: the snapshot was released at `maxPages`. */
  truncated: boolean;
}

/**
 * Reads the pages that follow the first page of a `Records` result, `maxPages` at most, and then releases the snapshot
 * on the device: always, also after the last page (the device holds it until it is closed), on a failure and when
 * `signal` aborts (what was read by then is returned as truncated). A collection that fitted its first page holds
 * nothing. It holds the device while it runs: polling waits.
 */
export async function readRecords(
  session: DeviceSession,
  info: ActionInfo,
  first: RecordsPage,
  maxPages = 20,
  signal?: AbortSignal,
): Promise<Records> {
  const records = first.records.map((r) => r.fields);
  let token = first.pageToken;
  if (token.length === 0) return { records, truncated: false };
  // A token that names the snapshot, to close it: the last page has none of its own.
  let held = token;
  const release = session.hold();
  try {
    for (let pages = 1; token.length > 0 && pages < maxPages && !signal?.aborted; pages++) {
      const next = await session.readResultPage(info, token);
      records.push(...next.records.map((r) => r.fields));
      held = token;
      token = next.pageToken;
    }
    return { records, truncated: token.length > 0 };
  } finally {
    await session.closeResultPage(info, held);
    release();
  }
}

export interface StreamProgress {
  file: StreamFile;
  /** Bytes of this file read so far. */
  read: number;
  /** Bytes of all files read so far, and their total. */
  done: number;
  total: number;
}

export interface DownloadedFile {
  name: string;
  data: Uint8Array;
}

/** A file name the device may choose: a plain name, no path, nothing hidden (stricter than `rohi`, which saves into a directory). */
export const safeFileName = (name: string): boolean =>
  name.length > 0 && name.length <= 64 && !name.startsWith(".") && /^[A-Za-z0-9._-]+$/.test(name);

const MAX_STREAM_BYTES = 16 * 1024 * 1024;

/**
 * Reads every file of a stream in chunks and closes the stream, also when a read fails or `signal` aborts. Each chunk
 * must be the one that was asked for (stream, file, offset) and a file must end exactly at its announced size:
 * anything else fails instead of saving damaged data.
 */
export async function downloadStream(
  session: DeviceSession,
  stream: StreamInfo,
  onProgress?: (progress: StreamProgress) => void,
  signal?: AbortSignal,
): Promise<DownloadedFile[]> {
  const release = session.hold();
  try {
    let totalBytes = 0n;
    for (const file of stream.files) {
      if (file.sizeBytes < 0n || file.sizeBytes > BigInt(MAX_STREAM_BYTES) - totalBytes) {
        throw new ControlError(`The stream exceeds the ${MAX_STREAM_BYTES}-byte download limit`, "too-large");
      }
      totalBytes += file.sizeBytes;
    }
    const total = Number(totalBytes);
    const files: DownloadedFile[] = [];
    let done = 0;
    for (const file of stream.files) {
      if (!safeFileName(file.name)) throw new ControlError(`The device named a file "${file.name}", which is not a plain file name`, "protocol");
      const size = Number(file.sizeBytes);
      const data = new Uint8Array(size);
      let offset = 0;
      for (;;) {
        if (signal?.aborted) throw new ControlError("The download was stopped", "protocol");
        const chunk = await session.readStream(stream.serviceId, stream.id, file.id, BigInt(offset));
        if (chunk.streamId !== stream.id || chunk.fileId !== file.id || chunk.offset !== BigInt(offset)) {
          throw new ControlError(`${file.name}: the device answered with another part of the stream`, "protocol");
        }
        if (offset + chunk.data.length > size) throw new ControlError(`${file.name}: the device sent more than the announced ${size} bytes`, "protocol");
        data.set(chunk.data, offset);
        offset += chunk.data.length;
        done += chunk.data.length;
        onProgress?.({ file, read: offset, done, total });
        if (chunk.eof) break;
        if (chunk.data.length === 0) throw new ControlError(`${file.name}: the device stopped before the end of the file`, "protocol");
      }
      if (offset !== size) throw new ControlError(`${file.name}: ${offset} of ${size} bytes arrived`, "protocol");
      files.push({ name: file.name, data });
    }
    return files;
  } finally {
    await session.closeStream(stream.serviceId, stream.id);
    release();
  }
}
