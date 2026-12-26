import { ErrorCode, type ActionArg, type ActionInfo, type FeedPage, type FieldValue } from "../../../gen/rohi/control/v2/control_pb";
import { ControlError } from "../../../core/control/client";
import { readRecords } from "../../../core/session/results";
import { OutcomeUnknownError, type DeviceSession } from "../../../core/session/session";
import { OpenStream } from "./stream";

/** Most pages of a `Records` result that are read. */
export const MAX_PAGES = 20;

/** What one run of an action ended with: a result of one of the five formats, or a failure. */
export type Outcome =
  | { kind: "empty" }
  | { kind: "inline"; fields: FieldValue[] }
  | { kind: "records"; records: FieldValue[][]; truncated: boolean }
  | { kind: "feed"; page: FeedPage }
  | { kind: "stream"; stream: OpenStream }
  | { kind: "failure"; title: string; message: string };

function failure(error: unknown): Outcome {
  const failed = (title: string, message: string): Outcome => ({ kind: "failure", title, message });
  if (error instanceof OutcomeUnknownError) return failed("Not confirmed", error.message);
  // Any other error could quote an argument.
  if (!(error instanceof ControlError)) return failed("Not sent", "The request could not be sent.");
  if (error.code === ErrorCode.BUSY) return failed("Device busy", error.message);
  if (typeof error.code === "number") return failed("The device answered with an error", error.message);
  return failed(error.code === "offline" || error.code === "too-large" ? "Not sent" : "No result", error.message);
}

/**
 * Sends the action once and reads its result. It never rejects and never sends anything again. When the view is gone
 * (`wanted` is false when the first page arrives, or `signal` aborts later) the further pages are not read, only
 * released; a stream is left to the caller to release.
 */
export async function runAction(
  session: DeviceSession,
  info: ActionInfo,
  args: ActionArg[],
  wanted: () => boolean = () => true,
  signal?: AbortSignal,
): Promise<Outcome> {
  try {
    const answer = await session.invoke(info, args);
    switch (answer.case) {
      case "actionEmpty":
        return { kind: "empty" };
      case "actionInline":
        return { kind: "inline", fields: answer.value.fields };
      case "recordsPage":
        try {
          return { kind: "records", ...(await readRecords(session, info, answer.value, wanted() ? MAX_PAGES : 1, signal)) };
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return { kind: "failure", title: "Result not read", message: `The action ran, but its records could not all be read: ${reason}` };
        }
      case "feedPage":
        return { kind: "feed", page: answer.value };
      case "actionStream":
        return { kind: "stream", stream: new OpenStream(session, answer.value) };
      default:
        return { kind: "failure", title: "No result", message: "The device answered with something that is not a result of an action." };
    }
  } catch (error) {
    return failure(error);
  }
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/** One line about the result; for `Empty` it is the whole result. */
export function summary(outcome: Outcome): string {
  switch (outcome.kind) {
    case "empty":
      return "Done: the device accepted the action.";
    case "inline":
      return "The device returned one record.";
    case "records": {
      const { records, truncated } = outcome;
      if (truncated) return `${count(records.length, "record")}. The list was cut after ${MAX_PAGES} pages: the device has more.`;
      return records.length === 0 ? "No records." : `${count(records.length, "record")}.`;
    }
    case "feed":
      return outcome.page.data.length === 0 ? "Nothing newer." : `Read up to entry ${outcome.page.cursor}.`;
    case "stream":
      return `The device prepared ${count(outcome.stream.info.files.length, "file")}.`;
    case "failure":
      return "";
  }
}
