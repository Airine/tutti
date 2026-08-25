export interface EnterpriseDesktopProtocolRegistrationInput {
  callbackProtocolScheme: string | null;
  isProtocolClientRegistered(scheme: string): boolean;
  isPackaged: boolean;
  registerProtocolClient(scheme: string): boolean;
}

export function registerEnterpriseDesktopProtocolClient(
  input: EnterpriseDesktopProtocolRegistrationInput
): void {
  if (!input.isPackaged || !input.callbackProtocolScheme) {
    return;
  }
  if (
    !input.registerProtocolClient(input.callbackProtocolScheme) &&
    !input.isProtocolClientRegistered(input.callbackProtocolScheme)
  ) {
    throw new Error(
      "Enterprise desktop could not register its required OIDC callback protocol."
    );
  }
}
