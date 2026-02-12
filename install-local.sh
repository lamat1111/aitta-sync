#!/bin/bash
# Local Plugin Installation Script for Obsidian
# This script copies the built plugin to your Obsidian vault for testing

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

# Functions
print_success() { echo -e "${GREEN}$1${NC}"; }
print_error() { echo -e "${RED}$1${NC}"; }
print_info() { echo -e "${CYAN}$1${NC}"; }

# Check if vault path provided
if [ -z "$1" ]; then
    print_error "Error: No vault path provided"
    echo "Usage: ./install-local.sh /path/to/your/vault"
    exit 1
fi

VAULT_PATH="$1"

# Validate vault path exists
if [ ! -d "$VAULT_PATH" ]; then
    print_error "Error: Vault path does not exist: $VAULT_PATH"
    exit 1
fi

# Check if dist folder exists
if [ ! -d "dist" ]; then
    print_error "Error: dist/ folder not found. Run 'npm run build' first."
    exit 1
fi

# Check if required files exist in dist
REQUIRED_FILES=("main.js" "manifest.json" "styles.css")
for file in "${REQUIRED_FILES[@]}"; do
    if [ ! -f "dist/$file" ]; then
        print_error "Error: dist/$file not found. Run 'npm run build' first."
        exit 1
    fi
done

# Create plugin directory in vault
PLUGIN_DIR="$VAULT_PATH/.obsidian/plugins/obsidian-qstorage-sync"
print_info "Creating plugin directory: $PLUGIN_DIR"

if [ ! -d "$PLUGIN_DIR" ]; then
    mkdir -p "$PLUGIN_DIR"
    print_success "✓ Created plugin directory"
else
    print_info "Plugin directory already exists"
fi

# Copy files from dist to plugin directory
print_info "Copying plugin files..."

cp "dist/main.js" "$PLUGIN_DIR/" && print_success "✓ Copied main.js" || { print_error "Error copying main.js"; exit 1; }
cp "dist/manifest.json" "$PLUGIN_DIR/" && print_success "✓ Copied manifest.json" || { print_error "Error copying manifest.json"; exit 1; }
cp "dist/styles.css" "$PLUGIN_DIR/" && print_success "✓ Copied styles.css" || { print_error "Error copying styles.css"; exit 1; }

print_success "\n✓ Plugin installed successfully!"
print_info "\nNext steps:"
print_info "1. Open Obsidian"
print_info "2. Settings → Community plugins → Reload plugins (or restart Obsidian)"
print_info "3. Enable 'QStorage Sync' in Community plugins"
