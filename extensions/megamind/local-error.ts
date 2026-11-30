/** Client-side validation failures. Never construct these from a server response. */
export type LocalIssue =
  | { kind: "attachment_missing" | "attachment_empty" | "attachment_too_large"; fileName: string }
  | { kind: "attachment_total" | "attachment_count" | "attachment_name_length" | "attachment_name_bytes" | "attachment_path" }
  | { kind: "v5_read_with" | "secret_file" };

export class LocalError extends Error {
  readonly issue: LocalIssue;

  constructor(issue: LocalIssue) {
    super(issue.kind);
    this.issue = issue;
  }
}
