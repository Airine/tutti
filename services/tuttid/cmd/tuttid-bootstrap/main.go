package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"

	workspacebiz "github.com/tutti-os/tutti/services/tuttid/biz/workspace"
	workspacedata "github.com/tutti-os/tutti/services/tuttid/data/workspace"
)

func main() {
	if err := run(context.Background()); err != nil {
		fmt.Fprintf(os.Stderr, "bootstrap tuttid assignment workspace: %v\n", err)
		os.Exit(1)
	}
}

func run(ctx context.Context) error {
	assignmentID := strings.TrimSpace(os.Getenv("TUTTI_ASSIGNMENT_ID"))
	assignmentName := strings.TrimSpace(os.Getenv("TUTTI_ASSIGNMENT_NAME"))
	if assignmentID == "" {
		return errors.New("TUTTI_ASSIGNMENT_ID is required")
	}
	if assignmentName == "" {
		return errors.New("TUTTI_ASSIGNMENT_NAME is required")
	}

	store, err := workspacedata.OpenSQLiteStore(workspacedata.DefaultDBPath())
	if err != nil {
		return err
	}
	defer store.Close()
	if err := store.Migrate(ctx); err != nil {
		return err
	}
	if _, err := store.Get(ctx, assignmentID); err != nil {
		if !errors.Is(err, workspacedata.ErrWorkspaceNotFound) {
			return err
		}
		if err := store.Create(ctx, workspacebiz.Summary{
			ID:   assignmentID,
			Name: assignmentName,
		}); err != nil {
			return err
		}
	}
	_, err = store.Open(ctx, assignmentID)
	return err
}
