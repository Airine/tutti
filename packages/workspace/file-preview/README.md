# @tutti-os/workspace-file-preview

Shared, host-neutral file preview helpers for workspace features.

This package owns file preview classification, safe byte handling, text
decoding, image mime resolution, and byte-limit helpers. Host adapters remain
responsible for reading bytes from the local workspace.

It also exposes a small React preview surface for consumers that want the shared
image, text, loading, and readonly rendering shell while keeping host-specific
icons and localized copy outside this package.

The React entrypoint also exports `WorkspaceFilePreviewPolicyProvider`. HTML is
inert by default: without an explicit provider, shared HTML previews render
escaped text instead of mounting a `srcdoc` iframe. Trusted Local hosts may opt
into the interactive preview with `allowActiveHtml={true}` above the complete
preview tree; remote hosts must keep it disabled.
