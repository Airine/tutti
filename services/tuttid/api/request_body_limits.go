package api

import "net/http"

const (
	maxAgentPromptRequestBodyBytes       int64 = 32 << 20
	maxWorkspaceGitPatchRequestBodyBytes int64 = 8 << 20
)

func limitAgentPromptRequestBody(w http.ResponseWriter, r *http.Request) {
	limitRequestBody(w, r, maxAgentPromptRequestBodyBytes)
}

func limitWorkspaceGitPatchRequestBody(w http.ResponseWriter, r *http.Request) {
	limitRequestBody(w, r, maxWorkspaceGitPatchRequestBodyBytes)
}

func limitRequestBody(w http.ResponseWriter, r *http.Request, maxBytes int64) {
	if r == nil || r.Body == nil {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
}
