# Local Plugin Installation Script for Obsidian
# This script copies the built plugin to your Obsidian vault for testing

param(
    [Parameter(Mandatory=$true, HelpMessage="Path to your Obsidian vault")]
    [string]$VaultPath
)

# Colors for output
function Write-Success { Write-Host $args -ForegroundColor Green }
function Write-Error { Write-Host $args -ForegroundColor Red }
function Write-Info { Write-Host $args -ForegroundColor Cyan }

# Validate vault path exists
if (-not (Test-Path $VaultPath)) {
    Write-Error "Error: Vault path does not exist: $VaultPath"
    exit 1
}

# Check if dist folder exists
if (-not (Test-Path "dist")) {
    Write-Error "Error: dist/ folder not found. Run 'npm run build' first."
    exit 1
}

# Check if required files exist in dist
$requiredFiles = @("main.js", "manifest.json", "styles.css")
foreach ($file in $requiredFiles) {
    if (-not (Test-Path "dist\$file")) {
        Write-Error "Error: dist\$file not found. Run 'npm run build' first."
        exit 1
    }
}

# Create plugin directory in vault
$pluginDir = Join-Path $VaultPath ".obsidian\plugins\obsidian-qstorage-sync"
Write-Info "Creating plugin directory: $pluginDir"

if (-not (Test-Path $pluginDir)) {
    New-Item -ItemType Directory -Path $pluginDir -Force | Out-Null
    Write-Success "✓ Created plugin directory"
} else {
    Write-Info "Plugin directory already exists"
}

# Copy files from dist to plugin directory
Write-Info "Copying plugin files..."

try {
    Copy-Item "dist\main.js" -Destination $pluginDir -Force
    Write-Success "✓ Copied main.js"

    Copy-Item "dist\manifest.json" -Destination $pluginDir -Force
    Write-Success "✓ Copied manifest.json"

    Copy-Item "dist\styles.css" -Destination $pluginDir -Force
    Write-Success "✓ Copied styles.css"

    Write-Success "`n✓ Plugin installed successfully!"
    Write-Info "`nNext steps:"
    Write-Info "1. Open Obsidian"
    Write-Info "2. Settings → Community plugins → Reload plugins (or restart Obsidian)"
    Write-Info "3. Enable 'QStorage Sync' in Community plugins"

} catch {
    Write-Error "Error copying files: $_"
    exit 1
}
