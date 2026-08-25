package main

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

const (
	address      = ":8088"
	artifactRoot = "/srv"
)

var artifacts = map[string]struct {
	contentType string
	fileName    string
}{
	"/assignment-runtime-arm64.tar.gz": {
		contentType: "application/gzip",
		fileName:    "assignment-runtime-arm64.tar.gz",
	},
	"/runtime-images-arm64.tar": {
		contentType: "application/x-tar",
		fileName:    "runtime-images-arm64.tar",
	},
	"/SHA256SUMS": {
		contentType: "text/plain; charset=utf-8",
		fileName:    "SHA256SUMS",
	},
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", health)
	mux.HandleFunc("/assignment-runtime-arm64.tar.gz", artifact)
	mux.HandleFunc("/runtime-images-arm64.tar", artifact)
	mux.HandleFunc("/SHA256SUMS", artifact)

	server := &http.Server{
		Addr:              address,
		Handler:           securityHeaders(mux),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       30 * time.Second,
		WriteTimeout:      5 * time.Minute,
		MaxHeaderBytes:    16 * 1024,
	}
	log.Printf("assignment runtime artifact server listening on %s", address)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

func health(response http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodGet {
		http.Error(response, "method_not_allowed", http.StatusMethodNotAllowed)
		return
	}
	response.Header().Set("Content-Type", "application/json")
	response.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(response).Encode(map[string]string{
		"status": "ok",
		"scope":  "assignment-runtime-artifacts",
	})
}

func artifact(response http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodGet {
		http.Error(response, "method_not_allowed", http.StatusMethodNotAllowed)
		return
	}
	definition, ok := artifacts[request.URL.Path]
	if !ok || request.URL.RawQuery != "" {
		http.NotFound(response, request)
		return
	}
	file, err := os.Open(filepath.Join(artifactRoot, definition.fileName))
	if err != nil {
		http.Error(response, "artifact_unavailable", http.StatusServiceUnavailable)
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		http.Error(response, "artifact_unavailable", http.StatusServiceUnavailable)
		return
	}
	response.Header().Set("Content-Type", definition.contentType)
	response.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	response.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	http.ServeContent(response, request, definition.fileName, time.Unix(0, 0), file)
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		response.Header().Set("X-Content-Type-Options", "nosniff")
		response.Header().Set("Content-Security-Policy", "default-src 'none'")
		next.ServeHTTP(response, request)
	})
}
