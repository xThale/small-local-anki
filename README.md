# Local Anki

A local browser interface for reviewing an AnkiWeb collection. Runs on Windows with Python 3.11+ and Git.

## Setup

```powershell
py -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
ankiweb-cli config set username YOU@example.com
ankiweb-cli login
ankiweb-cli sync --full download
python server.py
```

Open http://127.0.0.1:8754. The initial full download replaces the local collection; use it only after backing up any local changes. Keep the server running while studying, and use **Sync** to upload reviews.

## Features

- Deck overview, due counts, and review ratings with undo.
- Learning mode with temporary hard-card marks and filtering.
- Card media, note actions, and AnkiWeb sync.
