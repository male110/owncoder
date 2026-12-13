import type { ToolDef } from "@owncoder/llm";

export const SAVE_EXTRACT_TOOL = "save_extract";

export const SAVE_EXTRACT_TOOL_DEF: ToolDef = {
  type: "function",
  readOnly: true,
  function: {
    name: SAVE_EXTRACT_TOOL,
    description:
      "Call this EVERY time you receive file content from read_file — in the response right after that read_file result, " +
      "together with your next tool calls. This is required, not optional. It records what you still need from that content:\n" +
      "(a) Something there is useful: copy the exact snippets you need (signatures, line-numbered code, error text) into notes verbatim; do not paraphrase.\n" +
      "Keep what you save as precise and short as possible: no extra information, only the smallest exact snippet you actually need. " +
      "Narrow lineRange to just the necessary lines, and keep notes to just those lines rather than the whole result.\n" +
      "(b) Nothing there is useful: STILL call it and say so in notes, e.g. \"这里没有我需要的 xx 内容\" (optionally naming what you expected).\n" +
      "Why it matters: the full read_file result stays in your context until you call save_extract for it. " +
      "From your next turn the result is replaced by path + line range + your notes (regardless of its size), so whatever you did not keep will be gone from context. " +
      "If you do not call save_extract after a read_file result larger than 12000 characters, the system treats that content " +
      "as having nothing you need and replaces it with a \"no content you need\" placeholder. " +
      "Smaller results you do not save stay unchanged. " +
      "The original file is never modified; re-read the relevant lines with read_file (offset/limit) whenever you need them again.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative path of the file that was read, exactly as passed to read_file." },
        lineRange: { type: "string", description: "Line numbers or ranges from the read_file result, comma-separated as needed, e.g. '10-42,55-59'." },
        notes: {
          type: "string",
          description:
            "Either the exact snippets from the read_file result that you still need (verbatim, not paraphrased) — " +
            "keep them minimal: only the smallest precise snippet you actually need, with no extra information, " +
            "or, when nothing is needed, a statement such as \"这里没有我需要的 xx 内容\".",
        },
      },
      required: ["path", "lineRange", "notes"],
      additionalProperties: false,
    },
  },
};
