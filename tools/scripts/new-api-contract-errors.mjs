export class ContractFailure extends Error {
  constructor(code, message, protocol, check) {
    super(message);
    this.name = "ContractFailure";
    this.code = code;
    this.protocol = protocol;
    this.check = check;
  }

  withContext(protocol, check) {
    if (!this.protocol) this.protocol = protocol;
    if (!this.check) this.check = check;
    return this;
  }
}
