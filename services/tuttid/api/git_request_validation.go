package api

import "unicode/utf8"

const maxWorkspaceGitCWDCharacters = 4096

// validWorkspaceGitCWDContract enforces the OpenAPI string shape that the
// generated Go decoder does not validate. Business code separately applies a
// UTF-8 byte budget and the runner applies assignment-root confinement.
func validWorkspaceGitCWDContract(value string) bool {
	return utf8.ValidString(value) &&
		utf8.RuneCountInString(value) >= 1 &&
		utf8.RuneCountInString(value) <= maxWorkspaceGitCWDCharacters
}
