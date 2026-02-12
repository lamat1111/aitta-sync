# QStorage Sync for Obsidian

> Decentralized, privacy-first vault synchronization using Quilibrium's QStorage

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Obsidian Plugin](https://img.shields.io/badge/Obsidian-Plugin-7c3aed)](https://obsidian.md)
[![Version](https://img.shields.io/badge/version-1.0.0-blue)](https://github.com/yourusername/obsidian-qstorage-sync/releases)
[![Powered by Quilibrium](https://img.shields.io/badge/Powered%20by-Quilibrium-6B46C1)](https://quilibrium.com)

A powerful Obsidian plugin that synchronizes your vault across devices using **QStorage** - a decentralized, S3-compatible object storage service built on the **Quilibrium network**. Say goodbye to centralized cloud sync and hello to true data sovereignty.

---

## 🌐 Why Quilibrium QStorage?

Unlike traditional cloud storage (Dropbox, Google Drive, iCloud) that stores your data on centralized servers controlled by corporations, **Quilibrium QStorage** offers a fundamentally different approach:

### 🔐 **Encrypted by Default**
- **Protocol-level encryption** - Your data is encrypted at rest without any configuration
- **Transparent decryption** - Automatic decryption for authenticated users
- **Zero-knowledge architecture** - Only you can access your data

### 🌍 **Truly Decentralized**
- **Distributed network** - Data stored across multiple nodes, not single data centers
- **No single point of failure** - Network continues even if nodes go offline
- **Censorship-resistant** - No central authority can block or delete your data
- **You own your data** - True data sovereignty, not just a marketing term

### 🚀 **Enterprise Performance**
- **High-performance storage** - Fast uploads and downloads despite decentralization
- **Scalable infrastructure** - Handles vaults of any size
- **99.9% uptime** - Distributed architecture ensures reliability

### 🔧 **S3-Compatible API**
- **Drop-in replacement** - Works with existing S3 tools and workflows
- **Standard protocols** - No proprietary APIs or lock-in
- **Easy migration** - Switch from centralized storage with minimal changes

### 🛡️ **Privacy-First Philosophy**
- **Open-source principles** - Transparent, auditable infrastructure
- **No data mining** - Your notes aren't used for AI training or advertising
- **GDPR-friendly** - Data residency and privacy by design

**Learn more:** [Quilibrium Documentation](https://docs.quilibrium.com) | [QConsole](https://console.quilibrium.com)

---

## ✨ Features

- 🔄 **Smart Bidirectional Sync** - Automatically determines which files to upload/download based on timestamps
- 🎯 **Manual or Automatic** - Choose between on-demand sync or automatic background syncing
- ⚔️ **Intelligent Conflict Resolution** - 4 resolution strategies: Keep Newer, Keep Local, Keep Remote, or Keep Both
- 🚫 **File Exclusions** - Use glob patterns to exclude workspace settings, temp files, or large media folders
- 📦 **Large File Support** - Multipart upload for files ≥50MB with automatic chunking
- 🔄 **Auto-Retry Logic** - Network errors automatically retry with exponential backoff
- 📊 **Real-Time Status** - Status bar indicator shows current sync state at a glance
- 🔍 **Preview Changes** - Review exactly what will sync before it happens
- 🔐 **Privacy-First** - Decentralized storage with protocol-level encryption
- 🌍 **Cross-Platform** - Works on Windows, macOS, Linux, and mobile (iOS/Android)

---

## 🚀 Quick Start

### Prerequisites

1. **Obsidian** v1.0.0 or higher
2. **QStorage account** - Sign up at [QConsole](https://console.quilibrium.com)
3. **QStorage bucket** - Create a bucket in QConsole before installing the plugin

### Installation

#### Method 1: Manual Installation (For Testing)

1. Download the latest release from [Releases](https://github.com/yourusername/obsidian-qstorage-sync/releases)
2. Extract `main.js`, `manifest.json`, and `styles.css` to your vault's plugins folder:
   ```
   YourVault/.obsidian/plugins/obsidian-qstorage-sync/
   ```
3. Restart Obsidian or reload plugins
4. Enable "QStorage Sync" in Settings → Community plugins

#### Method 2: BRAT (Beta Testing)

1. Install the [BRAT plugin](https://github.com/TfTHacker/obsidian42-brat)
2. Add this repository URL in BRAT settings
3. BRAT will automatically install and update the plugin

#### Method 3: Community Plugins (Coming Soon)

Once approved, you'll be able to install directly from Obsidian's Community plugins browser.

### Initial Setup

1. Open Settings → QStorage Sync
2. Enter your QStorage credentials:
   - **Access Key ID** - From QConsole
   - **Secret Access Key** - From QConsole
   - **Bucket Name** - Your QStorage bucket
3. Click **"Test Connection"** to verify
4. Click **"Sync Now"** to perform your first sync
5. (Optional) Enable **"Auto Sync on File Change"** for automatic syncing

---

## 📖 Documentation

- **[User Guide](.agents/docs/user-guide.md)** - Complete feature documentation and workflows
- **[Installation Workflow](.agents/docs/obsidian-plugin-installation-workflow.md)** - Detailed installation and distribution guide
- **[Project Structure](.agents/docs/why-dist-folder.md)** - Understanding the build setup
- **[Product Requirements](prd-obsidian-qstorage-sync.md)** - Full PRD with technical specifications

---

## 🎯 How It Works

### Smart Bidirectional Sync

The plugin compares file modification timestamps to determine sync direction automatically:

| Scenario | Action |
|----------|--------|
| Local file is newer | Upload to QStorage |
| Remote file is newer | Download from QStorage |
| Both changed since last sync | Mark as conflict (user resolves) |
| Timestamps match | Skip (already synced) |
| File only exists locally | Upload (new file) |
| File only exists remotely | Download (new file) |

### Conflict Resolution

When the same file changes on multiple devices between syncs, you get 4 resolution options:

- **Keep Newer** (Recommended) - Automatically uses the most recent version
- **Keep Local** - Upload your local version to QStorage
- **Keep Remote** - Download the remote version from QStorage
- **Keep Both** - Creates a conflict copy (`filename-conflict-YYYY-MM-DDTHH-MM-SS.ext`)

### File Exclusions

Exclude files using glob patterns:

```
.obsidian/workspace.json       # Device-specific layout
.obsidian/workspace-mobile.json # Mobile layout
.trash/                         # Deleted files
*.tmp                           # Temporary files
attachments/videos/**           # Large media folders
```

---

## 🔧 Configuration

### Essential Settings

**Connection Settings**
- Access Key ID (required)
- Secret Access Key (required)
- Bucket Name (required)
- Bucket Prefix (optional) - Organize multiple vaults in one bucket

**Sync Settings**
- Enable/disable automatic sync
- Pause/resume auto-sync
- Manual "Sync Now" button

**File Exclusions**
- Glob pattern support
- One pattern per line
- Sensible defaults pre-configured

**Advanced**
- Force Full Sync (troubleshooting)
- Bucket Prefix Migration (rename/reorganize)

---

## 💡 Common Workflows

### Backup Your Vault

1. Configure QStorage credentials
2. Click "Sync Now"
3. Review preview (likely all uploads)
4. Click "Proceed"
5. ✅ Your vault is now backed up!

### Sync to New Device

1. Install Obsidian and plugin on new device
2. Enter same QStorage credentials
3. Click "Sync Now"
4. Review preview (likely all downloads)
5. Click "Proceed"
6. ✅ Your entire vault is now on the new device!

### Daily Multi-Device Use

1. Enable "Auto Sync on File Change"
2. Work normally - plugin syncs in background
3. Switch devices - plugin auto-syncs latest changes
4. ✅ All devices stay synchronized automatically!

---

## 🔐 Security & Privacy

### Quilibrium's Encryption-First Architecture

**Your data is encrypted by default** - no configuration needed:

- **Protocol-level encryption at rest** - All data encrypted on Quilibrium's network before storage
- **In-transit encryption** - HTTPS/TLS for all network communications
- **Transparent to users** - Automatic encryption on upload, automatic decryption on authorized download
- **Zero-knowledge design** - Only you (with valid credentials) can decrypt your data
- **Verified working** - Tested and confirmed ([encryption test](tests/encryption-verification-test.js))

**Why this matters:**
- Traditional cloud providers can access your unencrypted data
- Quilibrium's network-level encryption means **no one** can read your notes without your credentials
- Even if nodes are compromised, data remains encrypted

### Decentralized Storage Benefits

**No single point of control:**
- Data distributed across Quilibrium's decentralized network
- No single company or government can access, block, or censor your vault
- No risk of service shutdown taking your data with it
- True data sovereignty - you own and control your data

**Censorship-resistant:**
- No central authority can prevent you from accessing your vault
- Works even if individual nodes go offline
- Resistant to takedowns and government interference

**Privacy-respecting:**
- No data mining or analytics on your notes
- No AI training on your personal information
- No advertising targeting based on your vault content
- Open-source infrastructure you can audit

### Credential Storage

- Stored encrypted via Obsidian's secure data storage API
- Never logged to console or error messages
- Not included in sync operations
- Recommendation: Use dedicated QStorage credentials per device
- Rotate credentials periodically in [QConsole](https://console.quilibrium.com)

### Compare to Centralized Alternatives

| Feature | QStorage (Quilibrium) | Traditional Cloud |
|---------|----------------------|-------------------|
| **Encryption** | Protocol-level, always on | Optional, configuration required |
| **Data Access** | Only you (with credentials) | Provider + you + government requests |
| **Censorship** | Resistant (decentralized) | Vulnerable (single provider) |
| **Privacy** | No data mining | Often used for ads/AI training |
| **Control** | You own your data | Provider owns infrastructure |
| **Downtime Risk** | Distributed (resilient) | Single point of failure |
| **Lock-in** | S3-compatible (portable) | Proprietary APIs |

---

## 🛠️ Development

### Prerequisites

- Node.js 16+
- npm or yarn
- TypeScript knowledge

### Setup

```bash
# Clone repository
git clone https://github.com/yourusername/obsidian-qstorage-sync.git
cd obsidian-qstorage-sync

# Install dependencies
npm install

# Build plugin
npm run build

# Development mode (auto-rebuild on changes)
npm run dev

# Type checking
npx tsc --noEmit
```

### Project Structure

```
obsidian-qstorage-sync/
├── src/              # TypeScript source files
│   ├── main.ts       # Plugin entry point
│   ├── settings.ts   # Settings UI
│   ├── sync-engine.ts # Core sync logic
│   └── ...
├── dist/             # Build output (generated)
│   ├── main.js       # Bundled plugin
│   ├── manifest.json # Plugin metadata
│   └── styles.css    # CSS styles
├── tests/            # Test scripts
├── .agents/          # Documentation
└── package.json
```

### Local Testing

**Option 1: Install Script (Easiest)**
```bash
# PowerShell
.\install-local.ps1 "C:\path\to\your\vault"

# Bash
./install-local.sh /path/to/your/vault
```

**Option 2: Symbolic Link (Active Development)**
```powershell
# PowerShell (as Administrator)
cd "C:\path\to\vault\.obsidian\plugins"
New-Item -ItemType SymbolicLink -Name "obsidian-qstorage-sync" -Target "D:\GitHub\obsidian-qstorage-sync\dist"
```

Then run `npm run dev` for auto-rebuild on file changes.

### Testing QStorage API

```bash
cd tests
npm install
node qstorage-test.js
```

See [tests/README.md](tests/README.md) for details.

---

## 🐛 Troubleshooting

### Plugin Not Showing Up

- Verify files exist in `.obsidian/plugins/obsidian-qstorage-sync/`
- Check `main.js` size (~674KB)
- Restart Obsidian completely

### Sync Not Working

- Click "Test Connection" first
- Verify credentials in QConsole
- Check bucket exists
- Check Developer Console (`Ctrl+Shift+I`) for errors

### Files Not Syncing

- Check exclusion patterns
- Verify file permissions
- Try "Force Full Sync"
- Check timestamps (system clock synchronized?)

See [User Guide - Troubleshooting](.agents/docs/user-guide.md#troubleshooting) for more solutions.

---

## 📊 Technical Details

### Technology Stack

- **Language**: TypeScript
- **Build Tool**: esbuild
- **Storage SDK**: AWS SDK for JavaScript v3 (@aws-sdk/client-s3)
- **Platform**: Obsidian Plugin API v1.0.0+

### QStorage Configuration

```typescript
const s3Client = new S3Client({
  endpoint: 'https://qstorage.quilibrium.com',
  region: 'q-world-1',
  credentials: {
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
  },
  forcePathStyle: true, // Required for QStorage
});
```

### File Upload Strategy

- **Small files (<50MB)**: Single `PutObject` operation
- **Large files (≥50MB)**: Multipart upload with 5MB chunks
- **Concurrency**: 3 simultaneous uploads/downloads
- **Metadata**: File `mtime` stored in S3 object metadata (`x-amz-meta-mtime`)

### Error Handling

- **Transient errors**: Auto-retry 3 times with exponential backoff (1s, 2s, 4s)
- **Permanent errors**: Clear error messages with actionable guidance
- **File-specific errors**: Don't block other files from syncing

---

## 🗺️ Roadmap

### v1.0 (Current) ✅
- [x] Smart bidirectional sync
- [x] Manual and automatic sync modes
- [x] Conflict resolution
- [x] File exclusions
- [x] Large file support
- [x] Auto-retry logic
- [x] Status indicator

### v1.1 (Planned)
- [ ] Version history (restore old file versions)
- [ ] Delta sync (upload only changed parts)
- [ ] Compression (gzip for bandwidth optimization)
- [ ] Mobile performance optimizations
- [ ] Selective folder sync (include/exclude picker)

### v1.2 (Future)
- [ ] Smart markdown merge (line-level conflict resolution)
- [ ] Scheduled sync (hourly, daily)
- [ ] Soft delete / trash sync
- [ ] Multi-vault support
- [ ] Optional E2E encryption layer

---

## 🤝 Contributing

Contributions are welcome! Please read our contributing guidelines before submitting PRs.

### Development Guidelines

1. **Code Style**: Follow existing TypeScript patterns
2. **Commits**: Use conventional commits (`feat:`, `fix:`, `docs:`, etc.)
3. **Testing**: Test manually on desktop and mobile before submitting
4. **Documentation**: Update docs for new features

### Areas for Contribution

- 🐛 Bug fixes
- 📱 Mobile optimization
- 🌍 Internationalization (i18n)
- 📝 Documentation improvements
- ✨ Feature enhancements (see Roadmap)

---

## 📄 License

MIT License - see [LICENSE](LICENSE) file for details.

---

## 🌐 About Quilibrium & QStorage

### The Quilibrium Network

**Quilibrium** is a decentralized network built with privacy, security, and censorship resistance as core principles. The network itself is:

- **Open-source and decentralized** - Not controlled by any single entity
- **Permissionless** - Anyone can run nodes and build services on top
- **Privacy-first by design** - Protocol-level encryption and zero-knowledge architecture
- **Censorship-resistant** - Distributed globally with no central point of control

### QStorage: A Service on Quilibrium

**QStorage** is an **S3-compatible storage service** provided by **Quilibrium Inc.** that runs on the Quilibrium network:

- **Built by Quilibrium Inc.** - But leverages the decentralized Quilibrium network
- **S3-compatible API** - Works with existing S3 tools and workflows
- **Protocol-level encryption** - Data encrypted by default at the network level
- **Distributed storage** - Your data stored across network nodes, not centralized servers
- **One implementation among many** - Other services can (and may) be built on Quilibrium

**Key distinction:** QStorage is a commercial service from Quilibrium Inc., but it operates on the open, decentralized Quilibrium network. Think of it like:
- **Quilibrium Network** = The decentralized infrastructure (like HTTP protocol)
- **QStorage** = A service built on that infrastructure (like a website using HTTP)

### Other Quilibrium Services

**QKMS** (Key Management System)
- Secure multi-party key management
- Decentralized cryptographic operations
- No single point of key compromise

### Learn More

- 🌍 **Website**: [quilibrium.com](https://quilibrium.com)
- 📚 **Documentation**: [Quilibrium Docs](https://docs.quilibrium.com)
- 🔧 **QConsole**: [console.quilibrium.com](https://console.quilibrium.com) (Manage your QStorage account)
- 💬 **Community**: Join the Quilibrium community to learn about decentralized infrastructure

**Why this architecture matters for Obsidian users:**
- Your notes deserve the same privacy as your thoughts
- **Network is decentralized** - Not dependent on any single company's survival
- **Service uses the network** - QStorage leverages the network's security guarantees
- Encryption by default = peace of mind
- If QStorage ever went away, other services could fill the gap (S3-compatible API)

---

## 🙏 Acknowledgments

- **Obsidian team** - For the excellent plugin API and commitment to local-first software
- **Quilibrium team** - For building privacy-respecting, decentralized infrastructure that makes this plugin possible
- **Community** - For feedback, testing, and spreading the word about decentralized alternatives

---

## 📞 Support

### Plugin Support
- **Quick Start**: See [Quick Start Guide](.agents/docs/quick-start.md)
- **Full Documentation**: [Complete User Guide](.agents/docs/user-guide.md)
- **Bug Reports**: [GitHub Issues](https://github.com/yourusername/obsidian-qstorage-sync/issues)
- **Installation Help**: [Installation Workflow](.agents/docs/obsidian-plugin-installation-workflow.md)

### QStorage & Quilibrium Support
- **QStorage Console**: https://console.quilibrium.com
- **Quilibrium Docs**: https://q-docs-fhe783gdr653.netlify.app/docs/api/overview/
- **Get Credentials**: Create account at [QConsole](https://console.quilibrium.com)
- **QStorage Issues**: Contact Quilibrium support through their official channels

---

## ⭐ Show Your Support

If you find this plugin useful, please consider:
- ⭐ Starring the repository
- 🐛 Reporting bugs or suggesting features
- 📣 Sharing with the Obsidian community
- 🤝 Contributing code or documentation

---

**Built with ❤️ for the Obsidian and Quilibrium communities**

_Last updated: 2026-02-12_
