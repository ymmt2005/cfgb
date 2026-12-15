// Package cfgb embeds the renderer shipped inside the executable.
package cfgb

import "embed"

// FS holds the embedded renderer.
// Patterns are relative to the module root.
//
//go:embed all:renderer/src
//go:embed all:renderer/public
//go:embed renderer/package.json renderer/package-lock.json renderer/astro.config.mjs renderer/tsconfig.json
var FS embed.FS
