export type RemoteTarget = { host: string; root: string };
export type RemoteEntry = { name: string; directory: boolean };
export type RemoteRequest = RemoteTarget & { path: string } & (
  | { op: "list" | "read" }
  | { op: "write"; original: string; content: string }
);
