import { signal } from "@preact/signals";
import type { StreamInfo } from "../../../gen/rohi/control/v2/control_pb";
import { downloadStream, type DownloadedFile, type StreamProgress } from "../../../core/session/results";
import type { DeviceSession } from "../../../core/session/session";

export type StreamPhase =
  | { name: "open" }
  | { name: "downloading"; progress?: StreamProgress }
  | { name: "releasing" }
  | { name: "released" }
  /** Browsers may block every download of one click but the first: the files stay here to be saved one by one. */
  | { name: "saved"; files: DownloadedFile[] }
  | { name: "stopped" }
  | { name: "failed"; message: string };

/** A stream the device holds for this view. It is closed exactly once: by the download, or by `release`. */
export class OpenStream {
  readonly phase = signal<StreamPhase>({ name: "open" });
  private readonly abort = new AbortController();
  private readonly epoch: number;

  constructor(
    private readonly session: DeviceSession,
    readonly info: StreamInfo,
  ) {
    this.epoch = session.epoch.peek();
  }

  /** Reads every file, then saves them: a download that fails or is stopped saves nothing. */
  async download(save: (name: string, data: Uint8Array) => void): Promise<void> {
    if (this.phase.peek().name !== "open") return;
    this.phase.value = { name: "downloading" };
    try {
      const files = await downloadStream(
        this.session,
        this.info,
        (progress) => (this.phase.value = { name: "downloading", progress }),
        this.abort.signal,
      );
      // The last chunk may arrive after the stop.
      this.abort.signal.throwIfAborted();
      for (const file of files) save(file.name, file.data);
      this.phase.value = { name: "saved", files };
    } catch (error) {
      this.phase.value = this.abort.signal.aborted
        ? { name: "stopped" }
        : { name: "failed", message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Closes the stream; a running download stops and closes it itself. */
  async release(): Promise<void> {
    const { name } = this.phase.peek();
    if (name === "downloading") this.abort.abort();
    if (name !== "open") return;
    this.phase.value = { name: "releasing" };
    // On a later connection the same id may be another stream.
    if (this.session.epoch.peek() === this.epoch) await this.session.closeStream(this.info.serviceId, this.info.id);
    this.phase.value = { name: "released" };
  }
}
