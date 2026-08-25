import type {
  TerminalOutputChunk,
  TerminalOutputTransform
} from "../contracts/index.ts";

export type TerminalWriteData = string | Uint8Array;
export type TerminalOutputWriteMode = "append" | "replace";

export function resolveTerminalOutputWriteMode(input: {
  chunks: readonly TerminalOutputChunk[];
  chunksAreContiguous: boolean;
  epochChanged: boolean;
  hasOutputTransform: boolean;
  planReset: boolean;
  rawOutputEmpty: boolean;
}): TerminalOutputWriteMode | null {
  if (
    input.hasOutputTransform ||
    !input.chunksAreContiguous ||
    input.chunks.length === 0
  ) {
    return null;
  }
  if (input.epochChanged) {
    const hasAuthoritativeBytes = input.chunks.some(
      (chunk) => chunk.bytes !== undefined
    );
    if (hasAuthoritativeBytes || input.planReset || input.rawOutputEmpty) {
      return "replace";
    }
    return null;
  }
  return input.planReset ? "replace" : "append";
}

export function projectTerminalOutputWrites(input: {
  chunks: readonly TerminalOutputChunk[];
  outputTransform?: TerminalOutputTransform;
  sessionId: string;
}): TerminalWriteData[] {
  const writes: TerminalWriteData[] = [];
  for (const chunk of input.chunks) {
    if (!input.outputTransform && chunk.bytes) {
      if (chunk.bytes.byteLength > 0) {
        writes.push(chunk.bytes);
      }
      continue;
    }
    const transformed = input.outputTransform
      ? input.outputTransform({
          data: chunk.data,
          sessionId: input.sessionId
        })
      : chunk.data;
    if (transformed) {
      writes.push(transformed);
    }
  }
  return writes;
}
