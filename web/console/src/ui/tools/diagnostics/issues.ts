import type { GetServiceSchemaResponse } from "../../../gen/rohi/control/v2/control_pb";

/** The name the schema gives an issue code, or `code N` when it does not name it. */
export const issueName = (schema: GetServiceSchemaResponse, code: number): string =>
  schema.issues.find((issue) => issue.code === code)?.name || `code ${code}`;
