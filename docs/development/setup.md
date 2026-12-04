# Development setup

## Prerequisites

- Windows 10/11 (initial supported development target).
- Google Chrome.
- Node.js 20.11 or newer.
- npm 10.2 or newer.

## Install

From the repository root:

```powershell
npm install
```

## Run the extension in development

```powershell
npm run dev:extension
```

Follow the Vite/CRXJS output and load the generated unpacked extension in chrome://extensions with Developer mode enabled.

## Build and typecheck

```powershell
npm run typecheck
npm run build
```

The extension build output is generated locally and must not be committed.
