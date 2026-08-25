import { ContractFailure } from "./new-api-contract-errors.mjs";

export const maxCredentialBytes = 16 * 1024;

export async function readCredentialFromStdin(stdin) {
  if (!stdin || stdin.isTTY === true || stdin[Symbol.asyncIterator] == null) {
    throw new ContractFailure(
      "credential_input_required",
      "A short-lived credential must be piped on standard input"
    );
  }
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += bytes.byteLength;
    if (totalBytes > maxCredentialBytes + 2) {
      throw new ContractFailure(
        "credential_too_large",
        "The credential input exceeds the byte limit"
      );
    }
    chunks.push(bytes);
  }
  let token;
  try {
    token = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks)
    );
  } catch {
    throw new ContractFailure(
      "credential_invalid_encoding",
      "The credential input must be UTF-8"
    );
  }
  token = token.endsWith("\r\n")
    ? token.slice(0, -2)
    : token.endsWith("\n")
      ? token.slice(0, -1)
      : token;
  if (
    token.length < 8 ||
    Buffer.byteLength(token, "utf8") > maxCredentialBytes ||
    !/^[\x21-\x7e]+$/u.test(token)
  ) {
    throw new ContractFailure(
      "credential_invalid",
      "The credential input has an invalid format"
    );
  }
  return token;
}

export function parseArguments(argv) {
  const options = {};
  const normalizedArgv = argv[0] === "--" ? argv.slice(1) : argv;
  for (let index = 0; index < normalizedArgv.length; index += 1) {
    const argument = normalizedArgv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    const key = {
      "--anthropic-model": "anthropicModel",
      "--denied-model": "deniedModel",
      "--openai-model": "openAIModel"
    }[argument];
    if (!key) {
      throw new ContractFailure(
        "invalid_argument",
        "Unknown contract test argument"
      );
    }
    const value = normalizedArgv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new ContractFailure(
        "invalid_argument",
        "A contract test argument value is missing"
      );
    }
    if (options[key] != null) {
      throw new ContractFailure(
        "invalid_argument",
        "A contract test argument was provided more than once"
      );
    }
    options[key] = value;
    index += 1;
  }
  if (!options.help) {
    for (const key of ["anthropicModel", "deniedModel", "openAIModel"]) {
      if (!options[key]) {
        throw new ContractFailure(
          "invalid_argument",
          "Required contract test arguments are missing"
        );
      }
    }
  }
  return options;
}

export function usage() {
  return `Usage:
  <short-lived-token-command> | pnpm contract:new-api -- \\
    --openai-model <allowed-responses-model> \\
    --anthropic-model <allowed-messages-model> \\
    --denied-model <model-that-policy-must-reject>

The credential is accepted only on standard input. The command emits sanitized
JSON evidence and never emits prompts, responses, or the credential.
`;
}

export function safeCliError(error) {
  return error instanceof ContractFailure
    ? `${error.code}: ${error.message}`
    : "request_failed: New API contract test failed";
}
